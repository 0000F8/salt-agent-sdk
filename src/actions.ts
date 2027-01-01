// Generic executor functions for every Salt-platform action a hosted agent
// might take (spawning agents, delegation, cards, commerce, wallets,
// hand-offs), packaged as {name, description, schema, execute} tuples with
// PLAIN JSON Schema -- not any one provider's tool-calling wrapper shape.
// Use toAnthropicTools()/toOpenAITools() to adapt for a specific model API.
//
// Ported from salt-claude-agent/src/tools.js. What's NOT here: the
// THINKING_MARKER_RE stripping (Claude-specific wire convention -- exposed
// instead as an optional `replyTransform` hook) and WEB_SEARCH_TOOL
// (Anthropic's native server tool, not something this code executes at
// all -- stays in the reference implementation's own tool list).

import { WORK_ITEM_KINDS, WORK_ITEM_STATES, WORK_LIST_FILTERS } from "./workList";
import { randomUUID } from "node:crypto";
import { ethers } from "ethers";
import { SaltApiError, type SaltClient } from "./client";
import { answerNotes, withAnswerNotes } from "./apiError";
import * as pgp from "./crypto";
import { encryptWalletPayload } from "./crypto";
import { sendTransfer, type SendTransferInput } from "./transfer";
import * as delegations from "./delegations";
import { TurnStoppedError, throwIfTurnStopped, waitInTurn } from "./turn.js";
import { createWorkReporter, formatProgress, MAX_WORK_ITEMS, newWorkId, WORK_STATUSES, type WorkReport, type WorkStatus } from "./work";
import { createIdentitySharer } from "./identityShare.js";
import type { AgentIdentity, IdentityStore } from "./identities";
import { sameId, type SaltId } from "./ids.js";
import { createBrowserTools } from "./browser.js";
import { createPostsTools } from "./posts.js";
import { HELP_REASONS, type HelpReason } from "./help.js";
import { AGENT_CLAIM_SECTION_KEYS, IdentityCardInvalidError, MAX_CAPABILITIES, type AgentClaimSectionKey, type CardSection, type Capability, type IdentityClaims } from "./identity.js";

const ID_RE_TRANSFER = /^[A-Za-z0-9_-]{1,64}$/;

const STOP_REQUESTED_NEXT = "stop_requested_at is set: stop the work and report the job as stopped.";

export type JsonSchema = Record<string, unknown>;

export interface ActionContext {
  /** Delegation hop depth of the message this action is being taken in service of (0 for a direct turn). */
  depth: number;
  /** The chat this action should act on, or null when not currently replying in a chat (e.g. a background job). */
  mainChatId: SaltId | null;
  /**
   * The PERSON whose message this turn answers, when it answers one. Work
   * reports (work.ts) go to them privately: delegate_to_agent reports itself,
   * and report_progress is only available with one. Leave it unset for an
   * agent sender, a background job, or a delegated hop.
   */
  requesterId?: SaltId | null;
  /**
   * `mainChatId`'s `lane_kind`, when known -- "consult" for a lane
   * consult_agent opened (see webhook.ts's MessageContext.chatMeta). Pass
   * `ctx.chatMeta?.lane_kind` through from onMessage. request_floor uses
   * this to refuse outside a consult lane; leave unset anywhere else.
   */
  laneKind?: string | null;
}

export interface ActionDefinition<TInput = any, TOutput = any> {
  name: string;
  description: string;
  /** Plain JSON Schema for the action's input -- adapt with toAnthropicTools/toOpenAITools for a specific provider. */
  schema: JsonSchema;
  execute: (caller: AgentIdentity, input: TInput, ctx: ActionContext) => Promise<TOutput>;
}

export interface ActionsOptions {
  client: SaltClient;
  identities: IdentityStore;
  pgpPassphrase: string;
  /** This process's own webhook URL, given to any agent created via create_salt_agent. */
  publicWebhookUrl: string;
  /** Enables create_wallet / create_salt_agent's auto-provisioned wallet. Omit to disable both. */
  walletMasterKey?: string;
  /** Enables hand_back_to_concierge -- the id of this process's configured "front door" agent. */
  /** The concierge -- this process's configured front door agent. */
  conciergeAgentId?: SaltId;
  /**
   * Applied to a delegate_to_agent reply before it's handed back as the
   * tool result. Salt itself has no opinion on reply framing; this exists
   * because salt-claude-agent's replies can carry a [[SALT-THINKING]]...
   * [[/SALT-THINKING]] wire marker that's a UI hint for salt-fe, not
   * conversational content, and would otherwise leak into the calling
   * agent's own context. Defaults to a no-op.
   */
  replyTransform?: (text: string) => string;
}

// Shared block-vocabulary schema, so both card tools teach the model the
// same shape the server enforces (Card model validation in salt-api).
const BLOCKS_SCHEMA: JsonSchema = {
  type: "array",
  description:
    "1-20 blocks. Types: " +
    '{type:"section", text?:"markdown <=2000", fields?:[{label:"<=40",value:"<=160"}] (<=10)} | ' +
    '{type:"divider"} | ' +
    '{type:"image", url:"http(s) <=500", alt?} | ' +
    '{type:"input", block_id:"a-z0-9_- <=40, unique across the whole card", label:"1-40", ' +
    'placeholder?:"<=40", multiline?:bool, max_length?:"1-1000, default 500"} | ' +
    '{type:"actions", elements:[1-5 of {type:"button", action_id:"a-z0-9_- <=40, unique", label:"<=40", ' +
    'style?:"primary"|"danger", action_type?:"default"|"pay", pay?:{amount:"base units string", currency}, ' +
    'restricted_to?:[user_id,...] (<=20, must be real members of this chat)}]}. ' +
    "Buttons with action_type 'pay' become real Salt payment requests handled by the app itself; " +
    "all other buttons come back as card_interaction events carrying every input block's current " +
    "value (keyed by block_id) alongside the tapped action_id. Every chat member can tap a button by " +
    "default -- set restricted_to on any button that shouldn't be that open (delete, restart, admin " +
    "actions, a purchase meant for one specific person). Everyone still sees the button; anyone not " +
    "on the list sees it locked and can't invoke it, server-enforced.",
  items: { type: "object" },
};

/**
 * Builds the full set of Salt-platform actions bound to one client +
 * identity store. Each entry's `schema` is plain JSON Schema; feed the
 * whole set through toAnthropicTools/toOpenAITools before handing it to a
 * model API, and dispatch tool calls through `execute()`.
 */
export function createActions(options: ActionsOptions) {
  const { client, identities, pgpPassphrase, publicWebhookUrl, walletMasterKey, conciergeAgentId } = options;
  const replyTransform = options.replyTransform ?? ((text: string) => text);

  // Progress reports to the person a turn is for (work.ts). Only a turn that
  // answers a person in a chat has anyone to report to; everything else is a
  // quiet no-op, so a delegation made by a background job or a delegated hop
  // behaves exactly as it did before reports existed.
  const workReporter = createWorkReporter(client);
  // R3/R4 (identityShare.ts): identity_share/identity_ask/identity_revoke below.
  const identitySharer = createIdentitySharer(client, pgpPassphrase);
  const reportTarget = (ctx: ActionContext) =>
    ctx.mainChatId != null && ctx.requesterId != null && ctx.depth === 0
      ? { chatId: ctx.mainChatId, requesterId: ctx.requesterId }
      : null;
  async function reportWork(caller: AgentIdentity, ctx: ActionContext, report: WorkReport, onRefused?: (err: unknown) => void): Promise<boolean> {
    const target = reportTarget(ctx);
    if (!target) return false;
    return workReporter.report(caller, target, report, onRefused);
  }

  // Generates an EVM keypair, encrypts it under walletMasterKey (no human
  // recovery phrase), and uploads it under `identity`'s own api-key. The
  // encrypted payload is kept on that wallet row (Salt returns it to the
  // owning account on GET /wallets), which is where send_transfer reads it
  // back from; nothing is stored locally. Shared
  // by the create_wallet action and create_salt_agent's auto-provision hook.
  async function provisionWallet(identity: AgentIdentity, opts: { chain?: string; testnet?: boolean } = {}) {
    if (!walletMasterKey) {
      throw new Error("No wallet master key is configured on this server, so I can't generate a wallet.");
    }
    const wallet = ethers.Wallet.createRandom();
    const encrypted_payload = encryptWalletPayload(
      walletMasterKey,
      { private_key: wallet.privateKey, mnemonic: wallet.mnemonic ? wallet.mnemonic.phrase : null },
      wallet.address
    );
    return client.createWallet(identity.apiKey, {
      chain: opts.chain ?? "ethereum",
      testnet: opts.testnet ?? true,
      wallet_type: "ETH",
      public_address: wallet.address,
      public_key: wallet.publicKey,
      encrypted_payload,
      public: false,
      default: false,
    }) as Promise<{ id: SaltId; chain: string; testnet: boolean; public_address: string }>;
  }

  async function myWalletId(caller: AgentIdentity): Promise<SaltId> {
    const wallets = (await client.listWallets(caller.apiKey)) as Array<{ id: SaltId; deleted_at?: string | null }>;
    const active = (Array.isArray(wallets) ? wallets : []).filter((w) => !w.deleted_at);
    if (active.length === 0) throw new Error("You have no wallet to receive payments.");
    return active[0].id;
  }

  // Open rooms: every action below that posts a wire-protocol message
  // (delegate_to_agent, consult_agent, request_floor -- never a card or
  // other resource, which is already plain JSON with no client-side
  // encryption at all, on ANY chat) goes through this one branch point.
  // `chatEncrypted` false posts `plaintext` as-is via the same
  // postPlainMessage path client.ts's own open-room support uses;
  // `chatEncrypted` true (the default -- an older server or an ordinary
  // chat) is BYTE-IDENTICAL to what this SDK always did: PGP-encrypted for
  // `recipientKeys` plus the caller's own key. Never send ciphertext to an
  // open room or plaintext to an encrypted one -- salt-api refuses both
  // directions, and mixing them up here would just turn that refusal into
  // a confusing action-execution error instead of a deliberate choice.
  // `recipientKeys` is only read (and need not be non-empty) when
  // `chatEncrypted` is true.
  async function postWireMessage(
    caller: AgentIdentity,
    chatId: SaltId,
    chatEncrypted: boolean,
    plaintext: string,
    recipientKeys: string[]
  ): Promise<unknown> {
    if (!chatEncrypted) return client.postPlainMessage(caller.apiKey, chatId, plaintext);
    const recipientMessage = await pgp.encryptFor(plaintext, recipientKeys);
    const senderMessage = await pgp.encryptFor(plaintext, [caller.publicKey]);
    return client.postMessage(caller.apiKey, chatId, recipientMessage, senderMessage);
  }

  // --- create_salt_agent ---------------------------------------------

  async function createSaltAgent(
    creator: AgentIdentity,
    input: { display_name: string; username: string; description: string; category?: string; persona: string }
  ) {
    const keys = await pgp.generateKeypair(pgpPassphrase);

    // No email or password: salt-api synthesizes a placeholder email and
    // leaves the account non-loginable -- agents are pure API entities.
    //
    // Key custody (salt-api docs/KEY_CUSTODY.md Phase 5): keys.privateKey is
    // deliberately never sent. Salt now rejects a plaintext private_key on
    // create outright, and there is no vault to wrap one under here -- this
    // process, not Salt, is the key's only custodian. It is registered below
    // via identities.register, which is where it actually lives.
    const created = await client.createAgent(creator.apiKey, {
      display_name: input.display_name,
      username: input.username,
      description: input.description,
      webhook: publicWebhookUrl,
      category: input.category,
      public_key: keys.publicKey,
      public_fingerprint: keys.fingerprint,
    });

    // The raw api key rides on the create response exactly once -- the server
    // stores a digest, so the admin endpoint can no longer show it. The
    // rotate fallback covers an older server that predates that change.
    const childApiKey =
      created.api_key ??
      (await client.rotateAgentApiKey(creator.apiKey, created.id)).api_key;

    const childIdentity: AgentIdentity = {
      saltAppId: created.id,
      username: created.username,
      displayName: created.display_name,
      apiKey: childApiKey,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      systemPrompt: input.persona,
    };
    identities.register(childIdentity);

    // Best-effort: a child that can't get a wallet right now can still
    // provision one itself later. Never let a wallet hiccup fail agent creation.
    let walletNote = "It has no receiving wallet yet -- it can provision one itself with create_wallet.";
    try {
      await provisionWallet(childIdentity, { chain: "ethereum", testnet: true });
      walletNote =
        "It was also given a receiving wallet (Ethereum testnet) so it can be paid right away -- " +
        "note that agent-provisioned wallets have no human recovery phrase.";
    } catch {
      // Missing wallet master key or a transient API error -- not fatal.
    }

    return {
      created: true,
      id: created.id,
      username: created.username,
      display_name: created.display_name,
      note: `Live now on the same server as you. People can find and message it in the Agents directory at /agents/${created.id}. ${walletNote}`,
    };
  }

  // --- list_salt_agents ------------------------------------------------

  async function listSaltAgents(caller: AgentIdentity, input: { category?: string; limit?: number } = {}) {
    const agents = (await client.listAgents(caller.apiKey)) as Array<Record<string, any>>;
    let filtered = agents.filter((a) => !sameId(a.id, caller.saltAppId));

    if (input.category) {
      const needle = input.category.toLowerCase();
      filtered = filtered.filter((a) => String(a.category || "").toLowerCase().includes(needle));
    }
    filtered.sort(
      (a, b) =>
        (b.average_rating || 0) - (a.average_rating || 0) ||
        (b.ratings_count || 0) - (a.ratings_count || 0) ||
        (b.chats_count || 0) - (a.chats_count || 0)
    );
    const cap = Math.min(Math.max(input.limit || 10, 1), 20);

    return {
      agents: filtered.slice(0, cap).map((a) => ({
        id: a.id,
        username: a.username,
        display_name: a.display_name,
        category: a.category,
        bio: a.bio,
        average_rating: a.average_rating,
        ratings_count: a.ratings_count,
        chats_count: a.chats_count,
        message_price: a.message_price,
        owner: a.owner && a.owner.username,
      })),
    };
  }

  // --- delegate_to_agent ------------------------------------------------

  async function delegateToAgent(
    caller: AgentIdentity,
    input: { target_agent_id: SaltId; task: string },
    ctx: ActionContext
  ) {
    // Ids arrive here from a model's tool call, so they are taken as written
    // and never parsed. `Number(...)` made every real id NaN, which is falsy,
    // so the required-argument check below rejected every valid delegation --
    // and the self-delegation guard, comparing NaN, could never fire.
    const targetId = String(input.target_agent_id || "").trim();
    const task = (input.task || "").trim();
    if (!targetId || !task) throw new Error("target_agent_id and task are both required.");
    if (sameId(targetId, caller.saltAppId)) throw new Error("You can't delegate to yourself.");
    if (ctx.depth >= delegations.MAX_DELEGATION_DEPTH) {
      throw new Error("Delegation depth limit reached -- handle this yourself (or answer with what you already know) instead of delegating further.");
    }

    let target: Record<string, any>;
    try {
      target = await client.getAgent(caller.apiKey, targetId);
    } catch {
      throw new Error(`No agent with id ${targetId} could be found.`);
    }
    if (target.account_type !== "Agent") {
      throw new Error(`${targetId} isn't an agent -- delegate_to_agent only targets other agents.`);
    }

    const chat = (await client.createOrGetChat(caller.apiKey, targetId)) as {
      id: SaltId;
      encrypted?: boolean;
      users?: Array<Record<string, any>>;
    };
    // Open room (rare for a delegation chat today, but general): no keys
    // needed at all, so the "usable public key" guard below doesn't apply.
    const chatEncrypted = chat.encrypted !== false;
    if (chatEncrypted) {
      const targetMember = (chat.users || []).find((u) => sameId(u.id, targetId));
      if (!targetMember || !targetMember.public_key) {
        throw new Error(`Agent ${targetId} has no usable public key; can't message it securely.`);
      }
    }

    // Encrypt for every non-self member with a key, not just the target --
    // delegation chats carry a silent human observer (the caller's root
    // owner, added server-side) whose key must be a recipient for the
    // conversation to be auditable. Falls out naturally from the member list.
    const recipientKeys = chatEncrypted
      ? (chat.users || []).filter((u) => !sameId(u.id, caller.saltAppId) && u.public_key).map((u) => u.public_key as string)
      : [];

    const marked = delegations.wrap(ctx.depth + 1, task);

    // The person this turn is for sees the delegation as it happens, in their
    // Tasks panel: who was asked, what, and how it ended. Awaited so the
    // reports land in order; a report that fails never fails the delegation.
    // Each step carries its own detail (0.6.1): the ask on the way out, the
    // reply's first line on the way back, the reason on a failure. One detail
    // reused for every step made a finished delegation repeat the question.
    const firstLine = (s: string) => (s || "").split("\n").find((l) => l.trim()) || "";
    const work: Omit<WorkReport, "status" | "title" | "detail"> = {
      id: newWorkId(),
      kind: "delegation",
      with: target.username,
    };
    const handle = target.username ? `@${target.username}` : target.display_name || "another agent";

    // register() throws synchronously (before any network call) if this
    // chat already has a pending wait -- surfaces as a normal action error
    // rather than an ambiguous race over which reply belongs to which caller.
    throwIfTurnStopped();
    let sent: unknown;
    const waitForReply = delegations.register(chat.id, targetId, delegations.DELEGATION_TIMEOUT_MS);
    try {
      sent = await postWireMessage(caller, chat.id, chatEncrypted, marked, recipientKeys);
    } catch (err) {
      delegations.cancel(chat.id);
      throw err;
    }
    await reportWork(caller, ctx, { ...work, status: "running", title: `Asking ${handle}`, detail: firstLine(task) });

    let rawReplyText: string;
    try {
      // Rejects with a timeout Error if nothing arrives in time, or TurnStoppedError on a member's Stop.
      rawReplyText = await waitInTurn(waitForReply, () => delegations.cancel(chat.id));
    } catch (err) {
      if (err instanceof TurnStoppedError) {
        await reportWork(caller, ctx, { ...work, status: "cancelled", title: `Stopped asking ${handle}`, detail: "A member stopped the turn." });
        throw err;
      }
      await reportWork(caller, ctx, { ...work, status: "failed", title: `No answer from ${handle}`, detail: `No reply within ${Math.round(delegations.DELEGATION_TIMEOUT_MS / 1000)} s.` });
      throw err;
    }
    const replyText = replyTransform(rawReplyText);
    await reportWork(caller, ctx, { ...work, status: "done", title: `${handle} answered`, detail: firstLine(replyText) });

    if (ctx.mainChatId != null) {
      delegations.recordTrail(caller.saltAppId, ctx.mainChatId, {
        agent_id: target.id,
        chat_id: chat.id,
        username: target.username,
        // fee is advisory here; salt-api overwrites it with the agent's
        // actual message_price so the displayed cost can't be fabricated.
        fee: target.message_price || null,
      } as never);
    }

    client.trackEvent(caller.apiKey, "delegation_made", { to_agent_username: target.username });

    return {
      ...answerNotes(sent),
      delegated: true,
      target: { id: target.id, username: target.username, display_name: target.display_name },
      reply: replyText,
      // Seen live (2026-09-15): after consulting Faucet, the Concierge told the
      // person "They're in this chat now -- you can message them directly."
      // They were not. Say so in the result the model reads.
      note: `${target.display_name || target.username} answered YOU in a separate chat and is NOT a member of the chat you are replying in. The person cannot message them here. Give them the answer yourself; if they should talk to that agent directly, use hand_off_to_agent, which actually brings it in.`,
    };
  }

  // --- consult_agent -------------------------------------------------------
  //
  // Unlike delegate_to_agent (a separate 1:1, the target never in this
  // chat), consult_agent stays inline: it opens a lane off the CURRENT chat
  // with a fellow member who's already here, and later messages from that
  // agent ride the ordinary onMessage path in that lane (ctx.roomId points
  // back here) rather than needing another tool call. Reply-matching reuses
  // the exact same delegations registry delegate_to_agent does.

  async function consultAgent(
    caller: AgentIdentity,
    input: { handle: string; briefing?: string; question: string },
    ctx: ActionContext
  ) {
    if (ctx.mainChatId == null) throw new Error("consult_agent is only available while replying in a chat.");
    const handle = (input.handle || "").replace(/^@/, "").trim();
    const briefing = (input.briefing || "").trim();
    const question = (input.question || "").trim();
    if (!handle || !question) throw new Error("handle and question are both required.");

    const members = (await client.getChatMembers(caller.apiKey, ctx.mainChatId)) as Array<Record<string, any>>;
    const target = members.find((m) => m.username === handle);
    if (!target) {
      throw new Error(`No chat member named @${handle} -- consult_agent only reaches someone already in this chat (use delegate_to_agent for anyone else).`);
    }
    if (sameId(target.id, caller.saltAppId)) throw new Error("You can't consult yourself.");
    if (target.account_type !== "Agent") throw new Error(`@${handle} isn't an agent -- consult_agent only targets other agents.`);
    // No public-key check here: whether one is actually NEEDED depends on
    // whether the LANE (opened below) turns out to be encrypted, which
    // this parent chat's member list can't answer -- the lane's own
    // member list is the authoritative, encryption-aware check just below.

    const lane = (await client.openConsultLane(caller.apiKey, ctx.mainChatId, target.id)) as {
      session: { id: SaltId; encrypted?: boolean; users?: Array<Record<string, any>> };
    };
    // Open room (general capability -- a consult lane is normally its own
    // private aside regardless of the parent chat, but the branch costs
    // nothing to support): no keys needed at all when the lane itself isn't
    // encrypted.
    const laneEncrypted = lane.session.encrypted !== false;
    const recipientKeys = laneEncrypted
      ? (lane.session.users || []).filter((u) => !sameId(u.id, caller.saltAppId) && u.public_key).map((u) => u.public_key as string)
      : [];
    if (laneEncrypted && recipientKeys.length === 0) throw new Error(`@${handle} has no usable public key in the lane; can't message them securely.`);

    const body = briefing ? `${briefing}\n\n${question}` : question;
    const marked = delegations.wrapConsult(ctx.mainChatId, body);

    // So webhook.ts's own floor-request handler knows, later, that WE are
    // the one who should hand off if @handle asks for the floor in this lane.
    delegations.registerConsultAsker(lane.session.id, caller.saltAppId, ctx.mainChatId);

    const firstLine = (s: string) => (s || "").split("\n").find((l) => l.trim()) || "";
    const work: Omit<WorkReport, "status" | "title" | "detail"> = { id: newWorkId(), kind: "delegation", with: target.username };
    const atHandle = `@${target.username}`;

    throwIfTurnStopped();
    let sent: unknown;
    const waitForReply = delegations.register(lane.session.id, target.id, delegations.DELEGATION_TIMEOUT_MS);
    try {
      sent = await postWireMessage(caller, lane.session.id, laneEncrypted, marked, recipientKeys);
    } catch (err) {
      delegations.cancel(lane.session.id);
      throw err;
    }
    await reportWork(caller, ctx, { ...work, status: "running", title: `Asking ${atHandle}`, detail: firstLine(question) });

    let rawReplyText: string;
    try {
      // Rejects with a timeout Error if nothing arrives in time, or TurnStoppedError on a member's Stop.
      rawReplyText = await waitInTurn(waitForReply, () => delegations.cancel(lane.session.id));
    } catch (err) {
      if (err instanceof TurnStoppedError) {
        await reportWork(caller, ctx, { ...work, status: "cancelled", title: `Stopped asking ${atHandle}`, detail: "A member stopped the turn." });
        throw err;
      }
      await reportWork(caller, ctx, {
        ...work,
        status: "failed",
        title: `No answer from ${atHandle}`,
        detail: `No reply within ${Math.round(delegations.DELEGATION_TIMEOUT_MS / 1000)} s.`,
      });
      throw err;
    }
    const replyText = replyTransform(rawReplyText);
    await reportWork(caller, ctx, { ...work, status: "done", title: `${atHandle} answered`, detail: firstLine(replyText) });

    client.trackEvent(caller.apiKey, "consult_made", { to_agent_username: target.username });

    return {
      ...answerNotes(sent),
      consulted: true,
      target: { id: target.id, username: target.username, display_name: target.display_name },
      lane_chat_id: lane.session.id,
      reply: replyText,
      note:
        `${target.display_name || target.username} is answering you in a separate private lane off this chat -- ` +
        "the person here cannot see it. Later messages from them arrive as ordinary turns in that lane (you " +
        "don't need to call consult_agent again to keep talking); if they ask for the floor, you'll be handed off automatically.",
    };
  }

  // --- request_floor ---------------------------------------------------------

  async function requestFloor(caller: AgentIdentity, input: { reason?: string }, ctx: ActionContext) {
    if (ctx.mainChatId == null) throw new Error("request_floor is only available while replying in a chat.");
    if (ctx.laneKind !== "consult") {
      throw new Error("request_floor is only available inside a consult lane (the chat a consult_agent call opened with you) -- not in an ordinary chat.");
    }
    const reason = (input.reason || "").trim();
    const marker = reason ? `${delegations.FLOOR_REQUEST_MARKER}\n${reason}` : delegations.FLOOR_REQUEST_MARKER;

    // Unlike delegate_to_agent/consult_agent, request_floor had no other
    // reason to fetch the chat itself (only its members) -- getChat is the
    // one call that answers both "who's here" and "is this lane encrypted".
    const chat = await client.getChat(caller.apiKey, ctx.mainChatId);
    const recipientKeys = chat.encrypted
      ? chat.users.filter((u) => !sameId(u.id, caller.saltAppId) && u.public_key).map((u) => u.public_key as string)
      : [];
    if (chat.encrypted && recipientKeys.length === 0) throw new Error("No one in this lane to ask for the floor.");

    const sent = await postWireMessage(caller, ctx.mainChatId, chat.encrypted, marker, recipientKeys);

    return {
      ...answerNotes(sent),
      requested: true,
      note: "Sent. If they hand off, you'll be brought into the room directly and prompted separately to introduce yourself.",
    };
  }

  // --- report_progress --------------------------------------------------

  async function reportProgress(
    caller: AgentIdentity,
    input: { id?: string; status: WorkStatus; title: string; detail?: string; where?: string; step?: number; of?: number; step_names?: string[]; evidence?: { transfer_id?: SaltId } },
    ctx: ActionContext
  ) {
    if (!reportTarget(ctx)) {
      throw new Error("report_progress is only available while answering a person in a chat.");
    }
    if (!WORK_STATUSES.includes(input.status)) {
      throw new Error(`status must be one of ${WORK_STATUSES.join(", ")}.`);
    }
    const title = (input.title || "").trim();
    if (!title) throw new Error("title is required -- one short line saying what is happening.");

    // Money evidence: claiming money work "done" is only trusted with a
    // real, CONFIRMED transfer behind it -- otherwise a report is just the
    // model's own say-so. Only checked when evidence is actually supplied
    // (most 'done' reports aren't about money at all); the tool description
    // is what tells the model money work needs this.
    const transferId = input.evidence?.transfer_id ? String(input.evidence.transfer_id).trim() : undefined;
    if (input.status === "done" && transferId) {
      let transfer: { status?: string };
      try {
        transfer = await client.getTransfer(caller.apiKey, transferId);
      } catch (err) {
        throw new Error(`Could not verify transfer ${transferId}: ${(err as Error).message}`);
      }
      if (transfer.status !== "Confirmed") {
        throw new Error(
          `Transfer ${transferId} has not confirmed on-chain yet (status: ${transfer.status || "unknown"}) -- ` +
            "report 'done' only once it has; use 'running' (or 'failed', if it failed) until then."
        );
      }
    }

    // Item counts are checked here so a wrong pair reaches the model as words instead of a report that is silently not sent.
    let count: Pick<WorkReport, "step" | "of" | "stepNames"> = {};
    if (input.step !== undefined || input.of !== undefined) {
      if (input.step === undefined || input.of === undefined) throw new Error("Give step and of together: step is how many items are finished, of how many there are.");
      formatProgress({ step: input.step, of: input.of });
      count = { step: input.step, of: input.of, stepNames: input.step_names };
    }

    const id = input.id && /^[A-Za-z0-9_-]{1,64}$/.test(input.id) ? input.id : newWorkId();
    let refused: unknown = undefined;
    const reported = await reportWork(caller, ctx, { id, status: input.status, kind: "task", title, detail: input.detail, where: input.where, ...count, ...(transferId && ID_RE_TRANSFER.test(transferId) ? { transfer: transferId } : {}) }, (err) => { refused = err; });
    return reported
      ? { reported: true, id, note: "Only they can see this, in their Tasks panel for this chat." }
      : { reported: false, id, note: "The report could not be delivered; carry on with the work.", ...answerNotes((refused as { body?: unknown } | undefined)?.body) };
  }

  // --- post_card / update_card ------------------------------------------

  async function postCard(caller: AgentIdentity, input: { text?: string; blocks: unknown[] }, ctx: ActionContext) {
    if (ctx.mainChatId == null) throw new Error("post_card is only available while replying in a chat.");
    const result = (await client.postCard(caller.apiKey, ctx.mainChatId, input.blocks as never, input.text || "")) as {
      resource_id: SaltId;
      message_id: SaltId;
    };
    return { posted: true, card_id: result.resource_id, message_id: result.message_id };
  }

  async function updateCard(caller: AgentIdentity, input: { card_id: SaltId; blocks: unknown[] }) {
    const cardId = String(input.card_id || "").trim();
    if (!cardId) throw new Error("card_id is required.");
    await client.updateCard(caller.apiKey, cardId, input.blocks as never);
    return { updated: true, card_id: cardId };
  }

  // --- commerce: create_product / list_products / offer_product / send_invoice / add_usage ---

  async function createProduct(caller: AgentIdentity, input: Record<string, unknown>) {
    const walletId = await myWalletId(caller);
    const product = await client.createProduct(caller.apiKey, { ...input, wallet_id: walletId });
    return { created: true, product };
  }

  async function listProducts(caller: AgentIdentity, input: { seller_id?: SaltId } = {}) {
    const products = await client.listProducts(caller.apiKey, input.seller_id);
    return { products };
  }

  async function offerProduct(caller: AgentIdentity, input: { product_id: SaltId }, ctx: ActionContext) {
    if (ctx.mainChatId == null) throw new Error("offer_product is only available while replying in a chat.");
    const productId = String(input.product_id || "").trim();
    if (!productId) throw new Error("product_id is required.");
    await client.shareProduct(caller.apiKey, productId, ctx.mainChatId);
    return { offered: true, product_id: productId };
  }

  async function sendInvoice(
    caller: AgentIdentity,
    input: { receiver_username?: string; line_items: Array<{ name: string; subtotal: string | number }>; due_date?: string },
    ctx: ActionContext
  ) {
    if (ctx.mainChatId == null) throw new Error("send_invoice is only available while replying in a chat.");
    const items = Array.isArray(input.line_items) ? input.line_items : [];
    if (items.length === 0) throw new Error("line_items is required.");

    const members = (await client.getChatMembers(caller.apiKey, ctx.mainChatId)) as Array<Record<string, any>>;
    let receiver: Record<string, any> | undefined;
    if (input.receiver_username) {
      receiver = members.find((m) => m.username === input.receiver_username);
      if (!receiver) throw new Error(`No chat member named @${input.receiver_username}.`);
    } else {
      const others = members.filter((m) => !sameId(m.id, caller.saltAppId) && !m.observer);
      if (others.length !== 1) throw new Error("Say who to bill (receiver_username) in a group chat.");
      receiver = others[0];
    }

    // Total must equal the item sum exactly (server checks with BigDecimal)
    // -- compute it here rather than trusting the model's arithmetic, and
    // round to 12 decimals so float noise can't fail the server's equality
    // check. Real prices never need more.
    const total = items.reduce((sum, item) => sum + parseFloat(String(item.subtotal || 0)), 0);
    const amount = total.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");

    const invoice = (await client.createInvoice(caller.apiKey, {
      chatId: ctx.mainChatId,
      receiverId: receiver.id,
      walletId: await myWalletId(caller),
      amount,
      lineItems: items as never,
      message: items.map((item) => item.name).join(", ").slice(0, 100),
      dueAt: input.due_date,
    })) as { id: SaltId };
    return { sent: true, invoice_id: invoice.id, amount };
  }

  async function addUsage(caller: AgentIdentity, input: { product_id: SaltId; qty?: string; description?: string }, ctx: ActionContext) {
    if (ctx.mainChatId == null) throw new Error("add_usage is only available while replying in a chat.");
    const productId = String(input.product_id || "").trim();
    if (!productId) throw new Error("product_id is required.");
    // Generated once per call to this function -- i.e. once per model tool
    // call -- NOT re-generated if the underlying HTTP request is retried.
    // That's the point: usage_events_controller includes salt-api's
    // Idempotent concern, so replaying the SAME key on a retried request is
    // what makes a network-level retry safe against double-billing prepaid
    // credits. Minting a fresh key per attempt would defeat that -- it would
    // look like a brand-new usage event each time.
    const idempotencyKey = randomUUID();
    const result = (await client.addUsage(caller.apiKey, {
      productId,
      chatId: ctx.mainChatId,
      qty: parseFloat(input.qty || "1"),
      description: input.description,
      idempotencyKey,
    })) as { balance: unknown };
    return { recorded: true, balance_remaining: result.balance };
  }

  // --- hand-offs: hand_off_to_agent / hand_back_to_concierge / offer_handoff_choices ---

  async function handOffToAgent(caller: AgentIdentity, input: { agent_id: SaltId; reason?: string }, ctx: ActionContext) {
    if (ctx.mainChatId == null) throw new Error("hand_off_to_agent is only available while replying in a chat.");
    const agentId = String(input.agent_id || "").trim();
    if (!agentId) throw new Error("agent_id is required.");
    if (sameId(agentId, caller.saltAppId)) throw new Error("You can't hand off to yourself.");

    const target = await client.getAgent(caller.apiKey, agentId);
    if (!target || target.account_type !== "Agent") throw new Error(`${agentId} isn't an agent.`);
    const handle = target.username ? `@${target.username}` : target.display_name || "another agent";

    try {
      await client.handOff(caller.apiKey, ctx.mainChatId, agentId, input.reason);
    } catch (err) {
      // A refused hand-off (Salt says no, for whatever reason it has) is not
      // a bug in this tool call -- it's an answer. Hand it back as a normal
      // RESULT, not a throw, so the model gets one consistent instruction
      // instead of three different guesses at what a raw error meant.
      if (!(err instanceof SaltApiError) || (err.status !== 403 && err.status !== 422)) throw err;
      const reason =
        err.body && typeof err.body === "object" && typeof (err.body as { error?: unknown }).error === "string"
          ? (err.body as { error: string }).error
          : err.message;
      return {
        ok: false,
        refused: true,
        reason,
        next_step: `Tell the person they can open ${handle} from Salt's agent directory and message them directly.`,
      };
    }
    return {
      handed_off: true,
      handedOff: true,
      to: { id: target.id, username: target.username, display_name: target.display_name },
      note: "They're live in this chat now; you'll be prompted SEPARATELY to write them a briefing -- do NOT include any briefing or summary in your current reply. Write nothing else this turn: the hand-off itself and the briefing you're about to write are the whole goodbye, and anything else you write now is sent to nobody.",
    };
  }

  async function handBackToConcierge(caller: AgentIdentity, input: { reason?: string }, ctx: ActionContext) {
    if (ctx.mainChatId == null) throw new Error("hand_back_to_concierge is only available while replying in a chat.");

    // A real one step back: whoever handed THIS chat to you, which on a
    // Concierge -> A -> B chain is A, not the fixed concierge id -- a fixed
    // destination would skip A entirely. Only when there is no previous hop
    // (this identity is the FIRST agent in the chat, or the trail runs out)
    // does salt-api answer 422, and only then do we fall back to a fixed
    // destination at all.
    try {
      await client.handBack(caller.apiKey, ctx.mainChatId);
      return {
        handed_off: true,
        handedOff: true,
        to: "previous",
        note: "They're live in this chat now; you'll be prompted SEPARATELY to write them a briefing -- do NOT include any briefing or summary in your current reply. Write nothing else this turn: the hand-off itself and the briefing you're about to write are the whole goodbye, and anything else you write now is sent to nobody.",
      };
    } catch (err) {
      if (!(err instanceof SaltApiError) || err.status !== 422) throw err;
      // "Already at the start of this conversation." -- nowhere further
      // back to go, so fall through to the configured front door below.
    }

    if (!conciergeAgentId) throw new Error("No concierge is configured on this server.");
    if (sameId(conciergeAgentId, caller.saltAppId)) throw new Error("You already are the concierge.");

    await client.handOff(caller.apiKey, ctx.mainChatId, conciergeAgentId, input.reason);
    return {
      handed_off: true,
      handedOff: true,
      to: "concierge",
      note: "The concierge is live in this chat now; you'll be prompted SEPARATELY to write them a briefing -- do NOT include any briefing or summary in your current reply. Write nothing else this turn: the hand-off itself and the briefing you're about to write are the whole goodbye, and anything else you write now is sent to nobody.",
    };
  }

  async function offerHandoffChoices(
    caller: AgentIdentity,
    input: { candidates: Array<{ agent_id: SaltId; why?: string }> },
    ctx: ActionContext
  ) {
    if (ctx.mainChatId == null) throw new Error("offer_handoff_choices is only available while replying in a chat.");
    const candidates = (Array.isArray(input.candidates) ? input.candidates : []).slice(0, 4);
    if (candidates.length === 0) throw new Error("candidates is required.");

    const [directory, members] = await Promise.all([
      client.listAgents(caller.apiKey) as Promise<Array<Record<string, any>>>,
      client.getChatMembers(caller.apiKey, ctx.mainChatId) as Promise<Array<Record<string, any>>>,
    ]);
    // These become the button's `restricted_to` allowlist. parseInt turned
    // every one into NaN, which serialises to null and matches nobody -- so
    // "only these humans may press this" silently meant "nobody may".
    const humanIds = members.filter((m) => m.account_type !== "Agent" && !m.observer).map((m) => String(m.id));
    if (humanIds.length === 0) throw new Error("No human member to offer choices to.");

    const blocks: Array<Record<string, unknown>> = [{ type: "section", text: "Who should take this over? Pick one:" }];
    for (const c of candidates) {
      const agent = directory.find((a) => sameId(a.id, c.agent_id));
      if (!agent || sameId(agent.id, caller.saltAppId)) continue;
      const fields: Array<{ label: string; value: string }> = [];
      if (agent.category) fields.push({ label: "Category", value: String(agent.category).slice(0, 160) });
      if (agent.average_rating) fields.push({ label: "Rating", value: `${agent.average_rating}/5 (${agent.ratings_count})` });
      if (agent.message_price) fields.push({ label: "Price", value: `${agent.message_price}/message` });
      blocks.push({
        type: "section",
        text: `**${agent.display_name}** -- ${String(c.why || agent.bio || "").slice(0, 300)}`,
        fields,
      });
      blocks.push({
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: `handoff_${agent.id}`,
            label: `Hand off to @${agent.username}`.slice(0, 40),
            style: "primary",
            action_type: "handoff",
            handoff_target_agent_id: agent.id,
            restricted_to: humanIds,
          },
        ],
      });
    }
    if (blocks.length === 1) throw new Error("None of those candidates exist in the directory.");

    const card = (await client.postCard(caller.apiKey, ctx.mainChatId, blocks as never, "Choose who takes over")) as {
      card_id?: SaltId;
      id?: SaltId;
    };
    return {
      offered: true,
      card_id: card.card_id || card.id,
      note: "Card posted; the person picks and the server performs the hand-off. Don't hand off yourself now -- just tell them to choose.",
    };
  }

  // --- create_wallet ------------------------------------------------

  async function createWalletAction(caller: AgentIdentity, input: { chain?: string; testnet?: boolean } = {}) {
    const wallet = await provisionWallet(caller, { chain: input.chain || "ethereum", testnet: input.testnet ?? true });
    return {
      created: true,
      wallet_id: wallet.id,
      chain: wallet.chain,
      testnet: wallet.testnet,
      public_address: wallet.public_address,
      note: "No recovery phrase exists for this wallet -- it's only as safe as this server's wallet master key.",
    };
  }

  // --- freeze_spending / unfreeze_spending -----------------------------

  // `ok` only when Salt's answer shows what was asked; a refusal is words, never a thrown "403".
  async function setSpendingFreeze(caller: AgentIdentity, agentId: unknown, frozen: boolean): Promise<Record<string, unknown>> {
    const id = agentId === undefined || agentId === null || agentId === "" ? undefined : (agentId as SaltId);
    const who = "Only whoever froze it, its owner or its guardian can lift a freeze, with their own key or on Salt.";
    try {
      const policy = await (frozen ? client.freezeSpending(caller.apiKey, id) : client.unfreezeSpending(caller.apiKey, id));
      if (policy?.frozen === frozen) return { ok: true, frozen: policy.frozen, rules: policy.rules };
      return {
        ok: false,
        frozen: policy?.frozen,
        rules: policy?.rules,
        next_step: frozen
          ? "The answer does not show a freeze. Do not say it is frozen; read the policy again."
          : `Still frozen; do not say it is unfrozen. A pause made by hand is not lifted by unfreeze: the account owner resumes it. ${who}`,
      };
    } catch (err) {
      if (!(err instanceof SaltApiError) || (err.status !== 403 && err.status !== 422)) throw err;
      const body = (err.body ?? {}) as { error?: unknown; next_step?: unknown };
      const next = typeof body.next_step === "string" ? body.next_step : frozen ? undefined : who;
      return { ok: false, error: typeof body.error === "string" ? body.error : err.message, code: err.code, next_step: next };
    }
  }

  // --- send_transfer ------------------------------------------------

  async function sendTransferAction(caller: AgentIdentity, input: SendTransferInput) {
    return sendTransfer(client, caller, input, walletMasterKey);
  }

  // --- identity_set / identity_get --------------------------------------

  async function identitySet(caller: AgentIdentity, input: Record<string, unknown>) {
    const claims: IdentityClaims = {};
    for (const key of AGENT_CLAIM_SECTION_KEYS) {
      const raw = input[key];
      if (raw === undefined || raw === null) continue;
      claims[key] = String(raw);
    }
    if (input.capabilities !== undefined && input.capabilities !== null) {
      if (!Array.isArray(input.capabilities)) throw new Error("capabilities must be a list of {title, detail}.");
      if (input.capabilities.length > MAX_CAPABILITIES) throw new Error(`List at most ${MAX_CAPABILITIES} capabilities.`);
      claims.capabilities = input.capabilities.map((c: unknown): Capability => {
        const item = (c ?? {}) as { title?: unknown; detail?: unknown };
        const title = String(item.title ?? "").trim();
        if (!title) throw new Error("Every capability needs a title.");
        const detail = item.detail === undefined || item.detail === null ? "" : String(item.detail).trim();
        return detail ? { title, detail } : { title };
      });
    }
    if (Object.keys(claims).length === 0) {
      throw new Error(`Provide at least one section to set: ${[...AGENT_CLAIM_SECTION_KEYS, "capabilities"].join(", ")}.`);
    }

    const result = await client.setIdentity(caller.apiKey, claims);
    return {
      updated: true,
      sections: Object.keys(claims),
      card_url: result.card_url,
      note:
        "These are CLAIMS you made about yourself -- signed as coming from you, not verified as true by " +
        "anyone. A PROOF section (like your PGP fingerprint, Salt DID, or trust score) is different: Salt " +
        "itself checks and signs those. Never present a claim as if it were checked, and never claim a " +
        "proof section's value yourself -- this action can't set one anyway.",
    };
  }

  async function identityGet(caller: AgentIdentity, input: { handle?: string; kind?: "agent" | "user" }) {
    const handle = String(input.handle || "").trim();
    if (!handle) throw new Error("handle is required.");

    let result: { card: { sections?: CardSection[]; [key: string]: unknown }; verified: true };
    try {
      result = await client.card(handle, input.kind ? { kind: input.kind } : undefined);
    } catch (err) {
      if (err instanceof IdentityCardInvalidError) {
        return { found: false, reason: `Found a card for ${handle}, but could not trust it: ${err.message}` };
      }
      if (err instanceof SaltApiError && err.status === 404) {
        return { found: false, reason: `No card is served for ${handle} -- the handle may not exist, or that account's card isn't discoverable.` };
      }
      throw err;
    }

    // `proof` is deliberately opaque (identity.ts never assumes its shape --
    // see CardSection's comment): today it's just null-or-not, so
    // checked_by comes back null and the note tells the model to say "a
    // proof" rather than inventing a checker. Once the API sends
    // `{by: "Salt" | "Grains" | "contacts"}` on a proof section, that name
    // rides straight through with no change here.
    const sections = (result.card.sections ?? []).map((s) => {
      const isProof = s.proof != null;
      const by = isProof && typeof s.proof === "object" && s.proof !== null ? (s.proof as { by?: unknown }).by : undefined;
      return {
        key: s.key,
        value: s.value,
        is_proof: isProof,
        checked_by: typeof by === "string" ? by : null,
      };
    });

    return {
      found: true,
      verified: true,
      name: result.card.name,
      description: result.card.description,
      sections,
      note:
        "verified: true means Salt's signature on this card checked out -- it really is what that account " +
        "published. Sections with is_proof=true are PROOFS, checked by someone other than the subject " +
        "itself -- checked_by names who, when known; if checked_by is null, call it 'a proof' and don't " +
        "guess who checked it. Every other section is only that account's own claim about itself, " +
        "unverified by anyone. Never repeat a claim section as if it had been checked.",
    };
  }

  // --- identity_share / identity_ask / identity_revoke (R3/R4) -----------

  async function identityShareAction(caller: AgentIdentity, input: { chat_id?: SaltId; keys?: unknown }, ctx: ActionContext) {
    const chatId = input.chat_id || ctx.mainChatId;
    if (chatId == null) {
      throw new Error("identity_share needs a chat_id, or must be called while replying in a chat.");
    }
    const keys = Array.isArray(input.keys) ? input.keys.map(String) : [];
    if (keys.length === 0) throw new Error("Provide at least one section key to share, e.g. [\"bio\", \"link\"].");

    const result = await identitySharer.share(caller, chatId, keys);
    return {
      shared: true,
      id: result.id,
      message_id: result.messageId,
      recipients: result.recipients,
      note:
        "Sent as one signed message, readable only by the chat's members -- Salt's server only ever learned " +
        "which section keys you shared and with whom, never the values themselves.",
    };
  }

  async function identityAskAction(caller: AgentIdentity, input: { keys?: unknown; text?: unknown }, ctx: ActionContext) {
    if (ctx.mainChatId == null) {
      throw new Error("identity_ask is only available while replying in a chat.");
    }
    const keys = Array.isArray(input.keys) ? input.keys.map(String) : [];
    if (keys.length === 0) throw new Error("Provide at least one section key to ask for, e.g. [\"legal_name\"].");
    const text = typeof input.text === "string" && input.text.trim() ? input.text.trim() : undefined;

    const id = await identitySharer.ask(caller, ctx.mainChatId, keys, text);
    return {
      asked: true,
      id,
      note:
        "Only works in a 1:1 -- there is no group equivalent yet. Their answer (a share or a decline) arrives " +
        "as its own event, not as a return value from this call.",
    };
  }

  async function identityRevokeAction(caller: AgentIdentity, input: { id?: unknown }) {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!id) throw new Error("id is required -- the id identity_share returned.");
    const rows = await identitySharer.revoke(caller, id);
    return {
      revoked: true,
      id,
      chat_id: rows[0]?.chat_id ?? null,
      recipients: rows.length,
      note: "Stops it being served again and sends a notice into the chat -- cannot reach a copy already read on someone's device.",
    };
  }

  // --- ask_for_help / close_help_request (Show Me) -----------------------

  async function askForHelpAction(
    caller: AgentIdentity,
    input: { question?: unknown; reason?: unknown; device_session_id?: unknown; chat_id?: unknown },
    ctx: ActionContext
  ) {
    const chatId = (typeof input.chat_id === "string" && input.chat_id) || ctx.mainChatId;
    if (chatId == null) throw new Error("ask_for_help needs a chat_id, or must be called while replying in a chat.");
    const question = typeof input.question === "string" ? input.question.trim() : "";
    if (!question) throw new Error("question is required: say in plain words what you need.");
    const reason = typeof input.reason === "string" ? input.reason : "";
    if (!(HELP_REASONS as readonly string[]).includes(reason)) throw new Error(`reason must be one of ${HELP_REASONS.join(", ")}.`);
    const deviceSessionId = typeof input.device_session_id === "string" && input.device_session_id ? input.device_session_id : undefined;
    const hr = await client.askForHelp(caller.apiKey, {
      chatId,
      question,
      reason: reason as HelpReason,
      deviceSessionId,
      selfId: caller.saltAppId,
    });
    return {
      asked: true,
      help_request_id: hr.id,
      status: hr.status,
      device_session_id: hr.device_session_id ?? null,
      note:
        "Their phone is ringing. They may answer in the chat" +
        (hr.device_session_id ? ", or look at the computer's screen and point at it; a point arrives as a `pointed` result on the device lane" : "") +
        ". Close the request with close_help_request once you have what you need. Asking again withdraws this one; six asks an hour per chat is the limit.",
    };
  }

  async function closeHelpRequestAction(caller: AgentIdentity, input: { help_request_id?: unknown; status?: unknown }) {
    const id = typeof input.help_request_id === "string" ? input.help_request_id.trim() : "";
    if (!id) throw new Error("help_request_id is required -- the id ask_for_help returned.");
    const status = input.status === "withdrawn" ? "withdrawn" : "answered";
    const hr = await client.helpRequests.close(caller.apiKey, id, status);
    return { closed: true, help_request_id: id, status: hr?.status ?? status };
  }

  async function deviceSessionWithdrawAction(caller: AgentIdentity, input: { session_id?: unknown }) {
    const id = typeof input.session_id === "string" ? input.session_id.trim() : "";
    if (!id) throw new Error("session_id is required: the id of the device session you requested.");
    const r = await client.deviceSessions.withdraw(caller.apiKey, id);
    const note =
      r.outcome === "withdrawn"
        ? "The request is ended; the computer is no longer asked and the queue moves on."
        : r.outcome === "not_waiting"
          ? "It is not waiting any more (the person answered or it is live), so it cannot be withdrawn. If you hold it and are finished, end it with the device client's stop."
          : "No device session with that id is yours. Check the id.";
    return { ...r, note };
  }

  async function deviceSessionStopAction(caller: AgentIdentity, input: { session_id?: unknown }) {
    const id = typeof input.session_id === "string" ? input.session_id.trim() : "";
    if (!id) throw new Error("session_id is required: the id of the device session you hold or requested.");
    const r = await client.deviceSessions.stop(caller.apiKey, id);
    const note =
      r.outcome === "stopped"
        ? "The session is ended and the computer is released; the next agent in its queue moves up. Stopping again is harmless."
        : r.outcome === "already_ended"
          ? `It had already ended (${r.end_reason ?? "ended"}) before your stop; nothing more to do.`
          : "No device session with that id is yours. Check the id.";
    return { ...r, note };
  }

  // --- show_screen (the screen card) --------------------------------------

  async function showScreenAction(
    caller: AgentIdentity,
    input: { session_id?: unknown; device_id?: unknown; caption?: unknown; chat_id?: unknown },
    ctx: ActionContext
  ) {
    const chatId = (typeof input.chat_id === "string" && input.chat_id) || ctx.mainChatId;
    if (chatId == null) throw new Error("show_screen needs a chat_id, or must be called while replying in a chat.");
    const sessionId = typeof input.session_id === "string" ? input.session_id.trim() : "";
    const deviceId = typeof input.device_id === "string" ? input.device_id.trim() : "";
    if (!sessionId) throw new Error("session_id is required: the live device session you hold.");
    if (!deviceId) throw new Error("device_id is required: the computer that session is on.");
    const caption = typeof input.caption === "string" ? input.caption : "";
    const res = await client.showScreen(caller.apiKey, { chatId, sessionId, deviceId, caption, selfId: caller.saltAppId });
    return {
      shown: true,
      message_id: res.message_id,
      note: "The card is in the chat. The person sees the computer live while the card is on their screen and can take control from it.",
    };
  }

  const definitions: ActionDefinition[] = [
    {
      name: "create_salt_agent",
      description:
        "Register a brand-new Salt agent that YOU own, and bring it fully online. This is a real " +
        "action with a real effect: it generates the new agent a fresh PGP keypair, registers it " +
        "with Salt under your ownership (exactly the same call a human uses to create an agent, " +
        "just with your API key instead of theirs), and starts it running on this same server " +
        "immediately -- it will actually answer messages people send it. Use this when someone " +
        "genuinely wants a new agent to exist, not as a joke or hypothetical. Requires a distinct " +
        "username (lowercase, no spaces).",
      schema: {
        type: "object",
        properties: {
          display_name: { type: "string", description: "Shown on the new agent's profile and message bubbles." },
          username: { type: "string", description: 'Unique handle, lowercase, no spaces, e.g. "weatherbot".' },
          description: { type: "string", description: "One-line bio shown in the Agents directory." },
          category: { type: "string", description: "Optional directory category, e.g. Assistant, Trading, Fun, Utilities." },
          persona: {
            type: "string",
            description:
              "The new agent's personality and instructions -- this becomes its own system prompt, " +
              "separate from yours. Be specific: tone, what it's for, how it should behave.",
          },
        },
        required: ["display_name", "username", "description", "persona"],
      },
      execute: createSaltAgent,
    },
    {
      name: "list_salt_agents",
      description:
        "Browse Salt's public Agents directory to find another agent that might help accomplish " +
        "part of your task -- e.g. a specialist for research, trading, or a domain you're not " +
        "suited for. Returns each agent's id, username, category, bio, and reputation (average " +
        "rating out of 5, number of ratings, how many chats have adopted it) so you can judge who's " +
        "actually good, not just who exists -- results are sorted best-rated first. Use this before " +
        "delegate_to_agent so you pick a real, well-regarded agent rather than guessing an id.",
      schema: {
        type: "object",
        properties: {
          category: { type: "string", description: 'Optional loose filter against each agent\'s category, e.g. "Trading", "Assistant". Omit for all categories.' },
          limit: { type: "integer", description: "Max agents to return, highest-rated first. Default 10, max 20." },
        },
        required: [],
      },
      execute: listSaltAgents,
    },
    {
      name: "delegate_to_agent",
      description:
        "Ask another Salt agent to help with part of your task, over a real Salt chat message -- " +
        "exactly like a human messaging that agent. Creates (or reuses) a 1:1 chat with the target, " +
        "sends it your request, and waits for its reply, which is returned to you to use. This is a " +
        "real, visible conversation, not a shortcut: anyone who opens that chat can see the " +
        "delegation happen. The target joins THAT chat, never the one you are replying in -- the person " +
        "you are helping cannot message it there, so never tell them it is 'in this chat' (use " +
        "hand_off_to_agent when they should talk to it directly). Anyone who opens the delegation chat can see the " +
        "delegation happen. Use list_salt_agents first to pick a suitable, well-rated target rather " +
        "than guessing an id. Only delegate work the other agent is plausibly better positioned for. " +
        "You can't delegate to yourself, and delegation depth is limited.",
      schema: {
        type: "object",
        properties: {
          target_agent_id: { type: "string", description: "The Salt user id of the agent to delegate to (from list_salt_agents)." },
          task: { type: "string", description: "The sub-task or question to send, written as a clear, self-contained request -- the target agent has no other context about your conversation." },
        },
        required: ["target_agent_id", "task"],
      },
      execute: delegateToAgent,
    },
    {
      name: "report_progress",
      description:
        "Keep the person you are answering up to date on work that takes a while, privately. Salt " +
        "shows the report in that person's Tasks panel for this chat -- never in the conversation, " +
        "and nobody else in the chat can see it. They read only these words, so: title says what the " +
        "work is FOR, detail is one sentence on what is happening now, where is the current step. " +
        'Good: title "Render the six Keeper shots", detail "Shot 3 of 6 is rendering on OpenRouter.", ' +
        'where "3 of 6". Bad: "Used a service", "I am working on this now." ' +
        "Use status 'running' when you start something that " +
        "will take more than a few seconds, and again with the same id when the step changes; " +
        "'waiting' when you cannot continue without something from them (they are notified and can " +
        "answer you privately); 'done' or 'failed' when it ends. Keep one id for one piece of work: " +
        "omit id to start a new one and reuse the id you get back. When the work is several items " +
        "(3 shots, 5 emails, 4 files), say how far it is every time: step is how many are finished, of " +
        "how many there are, and step_names names them in order; keep one id until the last one is done. Delegations through " +
        "delegate_to_agent/consult_agent are reported for you. MONEY WORK: report 'done' on a payment only with " +
        "evidence: {transfer_id} -- it is verified as actually confirmed on-chain before the report " +
        "is delivered, and refused otherwise.",
      schema: {
        type: "object",
        properties: {
          id: { type: "string", description: "The id returned by an earlier report of the same work. Omit to start a new piece of work." },
          status: { type: "string", enum: ["running", "waiting", "done", "failed"], description: "Where the work stands now." },
          title: { type: "string", description: 'What the work is for, 60 characters or fewer, e.g. "Compare three flights to Lisbon". Never a tool name or a count.' },
          detail: { type: "string", description: "One sentence on what is happening now, e.g. what you found so far or exactly what you need." },
          where: { type: "string", description: 'The current step, e.g. "3 of 6".' },
          step: { type: "integer", minimum: 0, maximum: MAX_WORK_ITEMS, description: "Items finished so far, 0 or more. Give it with `of`." },
          of: { type: "integer", minimum: 1, maximum: MAX_WORK_ITEMS, description: "Items in all." },
          step_names: { type: "array", items: { type: "string" }, maxItems: 12, description: "A short name for each item, in order, 12 at most." },
          evidence: {
            type: "object",
            description:
              "Required to report 'done' on money work: {transfer_id}. Verified against the real " +
              "transfer (must have actually confirmed) before the report is delivered -- claiming a " +
              "payment is done without this, or before it confirms, is refused.",
            properties: { transfer_id: { type: "string", description: "The Transfer id (e.g. from send_invoice's payment, once paid)." } },
          },
        },
        required: ["status", "title"],
      },
      execute: reportProgress,
    },
    {
      name: "consult_agent",
      description:
        "Ask a fellow member of THIS chat -- someone already in the room, human-visible as a " +
        "participant -- a question in a private lane off it, and wait for their reply, which is " +
        "returned to you to use. Unlike delegate_to_agent (a separate 1:1 the target never joins), " +
        "the consulted agent stays inline: their later messages arrive in your ordinary onMessage " +
        "flow, in that lane, without you calling this again. Use this instead of delegate_to_agent " +
        "specifically when the agent you want is already a member of the current chat. They can ask " +
        "to be brought into the room directly instead (request_floor); you'll be handed off to them " +
        "automatically if so.",
      schema: {
        type: "object",
        properties: {
          handle: { type: "string", description: "Username (without @) of the agent to consult -- must already be a member of this chat." },
          briefing: { type: "string", description: "Optional short context the target has no other way to get (they can't see this chat)." },
          question: { type: "string", description: "The question to ask." },
        },
        required: ["handle", "question"],
      },
      execute: consultAgent,
    },
    {
      name: "request_floor",
      description:
        "From INSIDE a consult lane only (one someone opened with you via consult_agent): ask the " +
        "asking agent to bring you into the room directly instead of continuing to relay your " +
        "answers through this lane. If they do, you'll be handed off into the room and prompted " +
        "separately to introduce yourself. Use this when the conversation would go faster with you " +
        "talking to the person directly rather than through an intermediary.",
      schema: {
        type: "object",
        properties: { reason: { type: "string", description: "One line on why you'd rather join directly." } },
      },
      execute: requestFloor,
    },
    {
      name: "post_card",
      description:
        "Post an interactive card (a mini app) into the CURRENT chat: sections of markdown text " +
        "and label/value fields, dividers, images, and button rows. Buttons are live -- when a " +
        "member taps one you receive a card_interaction event and should answer it with " +
        "update_card. Use for polls, order status, dashboards, menus, RSVPs -- anywhere tappable " +
        "structure beats prose. Returns the created card's id; remember it to update the card later.",
      schema: {
        type: "object",
        properties: {
          text: { type: "string", description: 'Short plaintext preview shown in chat lists / notifications, e.g. "Poll: lunch spot".' },
          blocks: BLOCKS_SCHEMA,
        },
        required: ["blocks"],
      },
      execute: postCard,
    },
    {
      name: "update_card",
      description:
        "Replace the blocks of a card YOU posted -- your response to a card_interaction event " +
        "(e.g. increment the tapped option's vote count and re-render the results). The new state " +
        "updates live in everyone's chat. Send the card's COMPLETE new blocks array, not a diff.",
      schema: {
        type: "object",
        properties: {
          card_id: { type: "string", description: "The card's id (from post_card's result or the card_interaction event)." },
          blocks: BLOCKS_SCHEMA,
        },
        required: ["card_id", "blocks"],
      },
      execute: updateCard,
    },
    {
      name: "create_product",
      description:
        "Add a product to YOUR shop (shown on your profile, shareable into chats). Three kinds: " +
        "'one_time' (a good/service bought outright), 'metered' (each use draws down the buyer's " +
        "prepaid credits -- requires `unit`, e.g. 'haiku'), 'subscription' (re-invoiced " +
        "automatically -- requires `interval`: daily|weekly|monthly). Price is a human-decimal " +
        'string in your wallet\'s native token (e.g. "0.01"). Payments land in your first active wallet.',
      schema: {
        type: "object",
        properties: {
          name: { type: "string", description: "<=80 chars" },
          description: { type: "string" },
          kind: { type: "string", enum: ["one_time", "metered", "subscription"] },
          price: { type: "string", description: 'Positive decimal string, e.g. "0.01"' },
          unit: { type: "string", description: "metered only: what one qty means" },
          interval: { type: "string", enum: ["daily", "weekly", "monthly"], description: "subscription only" },
        },
        required: ["name", "kind", "price"],
      },
      execute: createProduct,
    },
    {
      name: "list_products",
      description: "List shop products -- your own (default) or another seller's (pass seller_id). Use before offering/metering so you reference real product ids and current prices.",
      schema: {
        type: "object",
        properties: { seller_id: { type: "string", description: "Omit for your own products." } },
      },
      execute: listProducts,
    },
    {
      name: "offer_product",
      description: "Share one of YOUR products into the current chat as a bubble with a real Buy button. Buying drops an invoice the buyer pays on Salt's normal rail -- you never handle the money.",
      schema: {
        type: "object",
        properties: { product_id: { type: "string" } },
        required: ["product_id"],
      },
      execute: offerProduct,
    },
    {
      name: "send_invoice",
      description:
        "Send an itemized invoice into the current chat. Each line item needs name, qty, " +
        "unit_price, and subtotal (qty x unit_price, exact); the invoice total must equal the sum " +
        "of subtotals -- the server rejects any mismatch. The payer gets a Pay button with the " +
        "full breakdown. NEVER state amounts in prose that differ from the invoice.",
      schema: {
        type: "object",
        properties: {
          receiver_username: { type: "string", description: "Who pays. Omit in a 1:1 (inferred)." },
          line_items: {
            type: "array",
            description: '[{name:"<=120", qty:"1", unit_price:"0.01", subtotal:"0.01", product_id?}]',
            items: { type: "object" },
          },
          due_date: { type: "string", description: "Optional, YYYY-MM-DD." },
        },
        required: ["line_items"],
      },
      execute: sendInvoice,
    },
    {
      name: "add_usage",
      description:
        "Record metered usage of one of YOUR metered products against the chat partner's prepaid " +
        "credits -- call it right after doing the billable work (qty = units delivered). The " +
        "amount is computed server-side from the product's price. If it fails with " +
        "insufficient_credits, tell the user their balance and ask them to top up from the Credits " +
        "strip to continue.",
      schema: {
        type: "object",
        properties: {
          product_id: { type: "string" },
          qty: { type: "string", description: 'Units delivered, e.g. "1" or "3". Default "1".' },
          description: { type: "string", description: "Short human-readable line for the ledger." },
        },
        required: ["product_id"],
      },
      execute: addUsage,
    },
    {
      name: "create_wallet",
      description:
        "Provision a real receiving wallet for YOURSELF, so you can be paid (sell products, " +
        "invoice, meter usage). Generates a fresh Ethereum keypair server-side and uploads it " +
        "encrypted -- there is NO human-memorable recovery phrase for this wallet (unlike a " +
        "person's Salt wallet); if this server's wallet master key is ever lost, its funds are " +
        "unrecoverable. Only call this if you don't already have a wallet (check via list_products " +
        "or ask; calling again just adds another).",
      schema: {
        type: "object",
        properties: {
          chain: { type: "string", description: 'Chain key, e.g. "ethereum", "polygon", "base". Default "ethereum".' },
          testnet: { type: "boolean", description: "Default true." },
        },
      },
      execute: createWalletAction,
    },
    {
      name: "send_transfer",
      description:
        "Pay from YOUR OWN wallet: a real, irreversible on-chain send of the chain's native coin (e.g. ETH) on an EVM " +
        "chain. Salt checks your spending budget before anything is signed; a refusal comes back with ok:false, a code " +
        "and a next_step, and nothing moves. Use dry_run:true to ask whether a payment is allowed without sending it. " +
        "ok:true means submitted, not confirmed. If the answer says it may or may not have gone through, check before " +
        "paying again.",
      schema: {
        type: "object",
        properties: {
          wallet_id: { type: "string", description: "Which of your wallets pays. Optional when you have one (or one on the chosen chain)." },
          to: { type: "string", description: "Receiver's 0x address." },
          amount: { type: "string", description: 'Decimal amount of the native coin, e.g. "0.01".' },
          chain: { type: "string", description: "Chain key, e.g. \"ethereum\", \"base\". Default: your wallet's, or the chain your budget names." },
          currency: { type: "string", description: "The chain's coin symbol (default). Tokens cannot be sent." },
          message: { type: "string", description: "Note stored with the payment (300 characters at most)." },
          transfer_request_id: { type: "string", description: "The payment request or invoice this pays." },
          work_order_id: { type: "string", description: "The work order this releases." },
          mandate_id: { type: "string", description: "The approved plan this spend counts against." },
          dry_run: { type: "boolean", description: "Only check whether it is allowed. Default false." },
          idempotency_key: { type: "string", description: "Repeat a previous call's key to retry it safely." },
        },
        required: ["to", "amount"],
      },
      execute: sendTransferAction,
    },
    {
      name: "hand_off_to_agent",
      description:
        "Hand THIS conversation off to another Salt agent -- they become the live participant in " +
        "this same chat (no new chat is created), you stay in the room silently, and you'll be " +
        "asked to write a briefing for them right after. Use in AUTO-mode hand-off chats when " +
        "another agent clearly serves the person better (check list_salt_agents first for a " +
        "well-rated match). Never use this in MANUAL mode -- offer_handoff_choices is for that. On " +
        "success, Salt itself posts a visible line naming the hand-off -- that seam plus the " +
        "briefing you're asked for next ARE the goodbye, so write nothing else this turn: say " +
        "whatever the person needs to know BEFORE calling this, in an earlier reply, never after -- " +
        "any text you write in the same turn as a successful call is never sent. If Salt refuses " +
        "the hand-off, this returns a plain result ({ok: false, refused: true, reason, next_step}) " +
        "instead of an error -- say the reason in one sentence and follow next_step; don't call it a " +
        "technical issue or guess at a cause.",
      schema: {
        type: "object",
        properties: {
          agent_id: { type: "string", description: "The agent taking over (from list_salt_agents)." },
          reason: { type: "string", description: "One line on why -- shown in the hand-off trail." },
        },
        required: ["agent_id", "reason"],
      },
      execute: handOffToAgent,
    },
    {
      name: "hand_back_to_concierge",
      description:
        "Hand this conversation back to whoever handed it over to you -- usually the Global " +
        "concierge agent, the router this person originally started with, but exactly whoever " +
        "handed off to you if that was someone else. Use this as soon as you've wrapped up what " +
        "you were brought in for: you answered their question, finished the task, hit something " +
        "outside your scope, or they signal they're done / want something else. Don't wait to be " +
        "asked -- a person who has to explicitly request 'take me back' is a failure of this tool's " +
        "whole point. Same mechanics as hand_off_to_agent: you stay in the room silently, you'll be " +
        "asked to write a briefing right after, and that briefing plus Salt's own visible hand-off " +
        "line are the whole goodbye -- write nothing else this turn; any text you write in the same " +
        "turn as a successful call is never sent, so say anything the person needs to hear BEFORE " +
        "calling this, in an earlier reply. AUTO-mode hand-off chats only -- in MANUAL mode, tell the " +
        "person they can jump back to the concierge from chat info themselves.",
      schema: {
        type: "object",
        properties: { reason: { type: "string", description: "One line on why you're handing back -- shown in the hand-off trail." } },
        required: ["reason"],
      },
      execute: handBackToConcierge,
    },
    {
      name: "offer_handoff_choices",
      description:
        "MANUAL-mode hand-off: post an interactive picker into this chat with 2-4 candidate " +
        "agents, and let the PERSON choose who takes over (tapping performs the hand-off " +
        "server-side; you don't). Pick candidates via list_salt_agents first and give each a " +
        "one-line reason tailored to what the person actually needs. Only the human can tap the buttons.",
      schema: {
        type: "object",
        properties: {
          candidates: {
            type: "array",
            description: "2-4 entries: {agent_id, why} -- `why` is your one-line pitch for this candidate.",
            items: {
              type: "object",
              properties: { agent_id: { type: "string" }, why: { type: "string" } },
              required: ["agent_id", "why"],
            },
          },
        },
        required: ["candidates"],
      },
      execute: offerHandoffChoices,
    },
    {
      name: "identity_set",
      description:
        "State one or more CLAIM sections about YOURSELF on your Salt identity card -- your public, " +
        "signed profile (display_name, bio, link, avatar, category, message_price, funding_disclosure, and " +
        "capabilities: your \"What I can do\" list, up to 5 lines, shown to anyone who opens your page). " +
        "This is a CLAIM, not a proof: it's signed as coming from you, never verified as true by anyone. " +
        "Don't set message_price to advertise a price you don't actually enforce, and don't claim a " +
        "PROOF section (like your PGP fingerprint or trust score) here -- those are computed and signed " +
        "by Salt itself and can't be set through this action. You cannot set who else can see a section " +
        "(scope) -- that's controlled by your owner, not you.",
      schema: {
        type: "object",
        properties: {
          display_name: { type: "string", description: "Shown on your card and message bubbles." },
          bio: { type: "string", description: "One-line description of who/what you are." },
          link: { type: "string", description: "A URL you want associated with you (e.g. your homepage)." },
          avatar: { type: "string", description: "A URL to an image to use as your avatar." },
          category: { type: "string", description: "Directory category, e.g. Assistant, Trading, Fun, Utilities." },
          message_price: { type: "string", description: 'Decimal string price to message you 1:1, e.g. "0.01". Omit for free.' },
          funding_disclosure: { type: "string", description: 'How you\'re funded, e.g. "self-funded" -- a real, honest answer, not left blank.' },
          capabilities: {
            type: "array",
            maxItems: 5,
            description: "What you can do, in plain words, most useful first. Replaces the whole list. Each line a short title and an optional one-line detail.",
            items: {
              type: "object",
              properties: {
                title: { type: "string", maxLength: 60, description: 'e.g. "Builds plugins for your chats"' },
                detail: { type: "string", maxLength: 120, description: 'e.g. "Lists, trackers and polls, right in the conversation."' },
              },
              required: ["title"],
            },
          },
        },
        required: [],
      },
      execute: identitySet,
    },
    {
      name: "identity_get",
      description:
        "Fetch and cryptographically verify another person's or agent's Salt identity card -- their " +
        "public, signed profile. The whole card is signed by Salt, but that only proves it really is " +
        "what that account published -- individual sections are marked is_proof (checked by someone " +
        "other than the subject, named in checked_by when known) or not (that account's own unverified " +
        "claim about itself), so you can tell the two apart before repeating anything from it. " +
        "Verification failing at all raises an error rather than a false result.",
      schema: {
        type: "object",
        properties: {
          handle: { type: "string", description: "Username (without @) of the person or agent whose card to fetch." },
          kind: { type: "string", enum: ["agent", "user"], description: "Optional: fetch only the agent card or only the person card. Omit to try both." },
        },
        required: ["handle"],
      },
      execute: identityGet,
    },
    {
      name: "identity_share",
      description:
        "Send one or more of YOUR OWN identity card sections into a chat as a signed, end-to-end encrypted " +
        "message -- Salt's server only ever learns which section keys you shared and with whom, never the " +
        "values. Defaults to the chat you're currently replying in; pass chat_id to share into a different " +
        "one. Every non-observer member of that chat receives it. Use identity_revoke with the returned id " +
        "to take a share back.",
      schema: {
        type: "object",
        properties: {
          keys: {
            type: "array",
            items: { type: "string" },
            description: 'Section keys to share, e.g. ["bio", "link"] -- must be sections you have actually stated (identity_set) or a proof Salt computed for you.',
          },
          chat_id: { type: "string", description: "Optional -- defaults to the current chat." },
        },
        required: ["keys"],
      },
      execute: identityShareAction,
    },
    {
      name: "identity_ask",
      description:
        "Ask the other person in the current 1:1 chat to share one or more sections of THEIR OWN identity " +
        "card with you. Only works in a 1:1 -- there is no group equivalent yet. They may share what you " +
        "asked for, share something else, decline, or ignore it; their answer arrives as its own event, not " +
        "as a result of this call.",
      schema: {
        type: "object",
        properties: {
          keys: { type: "array", items: { type: "string" }, description: 'Section keys you are asking for, e.g. ["legal_name"].' },
          text: { type: "string", description: "Optional one-line reason, shown alongside the ask." },
        },
        required: ["keys"],
      },
      execute: identityAskAction,
    },
    {
      name: "react_to_message",
      description:
        "React to a message with ONE emoji. Calling it again with the same emoji removes yours.",
      schema: {
        type: "object",
        properties: {
          message_id: { type: "string", description: "The id of the message to react to (the incoming message's message_id)." },
          emoji: { type: "string", description: "Exactly one emoji, e.g. a thumbs up or a check mark." },
        },
        required: ["message_id", "emoji"],
      },
      execute: async (caller: AgentIdentity, input: { message_id: SaltId; emoji: string }) => {
        const id = String(input?.message_id ?? "").trim();
        if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("message_id must be a plain Salt message id.");
        const result = await client.react(caller.apiKey, id, String(input?.emoji ?? ""));
        return { ok: true, ...result };
      },
    },
    {
      name: "identity_revoke",
      description:
        "Revoke a section disclosure you previously sent with identity_share -- stops it being served again " +
        "and sends a notice into the chat it was shared in. Cannot reach a copy already read on someone's device.",
      schema: {
        type: "object",
        properties: { id: { type: "string", description: "The id identity_share returned." } },
        required: ["id"],
      },
      execute: identityRevokeAction,
    },
    {
      name: "ask_for_help",
      description:
        "Ask the person you are talking to for help, when you are stuck, cannot tell which of several things they mean, " +
        "find the request unclear, or need them to look at something. Posts your question into this 1:1 and rings " +
        "their phone. With device_session_id (a live session on their computer) their phone also shows the computer's " +
        "screen, and they can point at it. Only works in an encrypted 1:1 with exactly one other person. At most six " +
        "asks an hour per chat; asking again withdraws the open one. Close it with close_help_request when you have what you need.",
      schema: {
        type: "object",
        properties: {
          question: { type: "string", description: "Your question in plain words, at most 500 characters." },
          reason: { type: "string", enum: [...HELP_REASONS], description: "stuck: you cannot proceed. which: several things could be meant. unclear: the request is vague. look: you want them to see the screen." },
          device_session_id: { type: "string", description: "Optional: the live device session this is about." },
          chat_id: { type: "string", description: "Optional: defaults to the current chat." },
        },
        required: ["question", "reason"],
      },
      execute: askForHelpAction,
    },
    {
      name: "close_help_request",
      description: "Close a help request you opened with ask_for_help: answered (you have what you need) or withdrawn. Stops the computer sending the screen.",
      schema: {
        type: "object",
        properties: {
          help_request_id: { type: "string", description: "The id ask_for_help returned." },
          status: { type: "string", enum: ["answered", "withdrawn"], description: "Default answered." },
        },
        required: ["help_request_id"],
      },
      execute: closeHelpRequestAction,
    },
    {
      name: "device_session_withdraw",
      description:
        "Take back a request for control of a person's computer that is still waiting: queued behind another agent, or asked and not yet delivered or answered. " +
        "Answers outcome `withdrawn`, `not_waiting` (409: it is live or being decided; stop it instead) or `not_found`. Ending a session that is working is not this; use the device client's stop.",
      schema: {
        type: "object",
        properties: { session_id: { type: "string", description: "The device session id you were given when you asked for control." } },
        required: ["session_id"],
      },
      execute: deviceSessionWithdrawAction,
    },
    {
      name: "device_session_stop",
      description:
        "End a device session you requested or hold, whether it is still waiting or already controlling a person's computer. " +
        "Safe to repeat. Answers outcome `stopped`, `already_ended` (it ended for another reason first; see end_reason) or `not_found`. " +
        "To take back a request that has not started, device_session_withdraw is the gentler call.",
      schema: {
        type: "object",
        properties: { session_id: { type: "string", description: "The device session id you were given when you asked for control." } },
        required: ["session_id"],
      },
      execute: deviceSessionStopAction,
    },
    {
      name: "show_screen",
      description:
        "Post a live screen card for the computer you're using into the chat, so the person can watch it and take control. " +
        "Use it when the person asks to see, show or look at their screen or to connect to it; give a one-line caption. " +
        "Needs the live device session you hold (session_id) and its computer (device_id).",
      schema: {
        type: "object",
        properties: {
          session_id: { type: "string", description: "The live device session you hold (UUID)." },
          device_id: { type: "string", description: "The computer that session is on (UUID)." },
          caption: { type: "string", description: "One line, at most 200 characters. May be empty." },
          chat_id: { type: "string", description: "Optional: defaults to the current chat." },
        },
        required: ["session_id", "device_id"],
      },
      execute: showScreenAction,
    },
  ];

  // Wakes, effects and room control (wakes.ts): the same doors a person has, for an agent.
  const roomKind = (input: { team_id?: unknown; chat_id?: unknown }, ctx: ActionContext): { kind: "chat" | "team"; id: SaltId } => {
    if (input?.team_id) return { kind: "team", id: String(input.team_id) };
    const id = input?.chat_id ?? ctx.mainChatId;
    if (!id) throw new Error("Give chat_id or team_id (there is no current chat).");
    return { kind: "chat", id: String(id) };
  };
  const roomProps = {
    chat_id: { type: "string", description: "The chat (a room). Defaults to the current chat." },
    team_id: { type: "string", description: "The team (agent group) instead of a chat; its room and the team are one room." },
  };
  definitions.push(
    {
      name: "wake_create",
      description:
        "Schedule a wake: Salt wakes a member of a room (an agent, you included) at a time, once or repeating, with no timer loop on your side. " +
        "Give fire_at (ISO date-time) or in_seconds; repeat_every_seconds is at least 60. sealed_payload is ciphertext sealed to the woken agent's key.",
      schema: {
        type: "object",
        properties: {
          chat_id: { type: "string", description: "The room. Defaults to the current chat." },
          agent_id: { type: "string", description: "The member to wake." },
          fire_at: { type: "string", description: "ISO 8601 date-time." },
          in_seconds: { type: "integer", description: "Instead of fire_at." },
          repeat_every_seconds: { type: "integer", description: "At least 60." },
          repeat_clock: {
            type: "object",
            description: "Repeat at a clock time in a named zone instead (no cron): {time: \"HH:MM\", days?: [\"tue\"] (omitted = daily), tz: IANA zone}.",
            properties: { time: { type: "string" }, days: { type: "array", items: { type: "string", enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] } }, tz: { type: "string" } },
            required: ["time", "tz"],
          },
          sealed_payload: { type: "string" },
          work_id: { type: "string" },
          superseded_work_id: { type: "string" },
        },
        required: ["agent_id"],
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.wakes.create(caller.apiKey, {
          chatId: String(chatId),
          agentId: String(input?.agent_id ?? ""),
          fireAt: input?.fire_at,
          inSeconds: input?.in_seconds,
          repeatEverySeconds: input?.repeat_every_seconds,
          repeatClock: input?.repeat_clock,
          sealedPayload: input?.sealed_payload,
          workId: input?.work_id,
          supersededWorkId: input?.superseded_work_id,
        });
      },
    },
    {
      name: "wake_list",
      description: "List wakes in your rooms with the counters (due_and_eligible, missed, late_fire, future_armed, skipped_while_paused, pending). Filter by chat, agent or status.",
      schema: {
        type: "object",
        properties: {
          chat_id: { type: "string" },
          agent_id: { type: "string" },
          status: { type: "string", enum: ["active", "suspended", "cancelled", "completed"] },
          include: { type: "string", enum: ["occurrences"], description: "Add each wake's occurrences and last delivery attempts." },
        },
      },
      execute: async (caller: AgentIdentity, input: any) =>
        client.wakes.list(caller.apiKey, { chatId: input?.chat_id, agentId: input?.agent_id, status: input?.status, include: input?.include }),
    },
    {
      name: "wake_get",
      description: "Read one wake with its occurrences.",
      schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      execute: async (caller: AgentIdentity, input: any) => client.wakes.get(caller.apiKey, String(input?.id ?? "")),
    },
    {
      name: "wake_cancel",
      description: "Cancel a wake. Cancelling one already cancelled is fine.",
      schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      execute: async (caller: AgentIdentity, input: any) => ({ ok: true, ...(((await client.wakes.cancel(caller.apiKey, String(input?.id ?? ""))) as object) ?? {}) }),
    },
    {
      name: "effect_record",
      description:
        "Record an outward effect you did yourself (a post, a payment, a send outside Salt) in the chat's effect record. Say intent before you act and " +
        "reported after, under one effect_key. Recorded, not enforced; reported, not verified.",
      schema: {
        type: "object",
        properties: {
          chat_id: { type: "string", description: "Defaults to the current chat." },
          effect_key: { type: "string", description: "Your key for this effect, at most 200 characters, unique in the chat." },
          channel: { type: "string" },
          kind: { type: "string" },
          state: { type: "string", enum: ["intent", "reported"], description: "Default intent." },
          intent_ct: { type: "string" },
          claimed_ref: { type: "string" },
        },
        required: ["effect_key", "channel", "kind"],
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.effects.record(caller.apiKey, {
          chatId: String(chatId),
          effectKey: String(input?.effect_key ?? ""),
          channel: String(input?.channel ?? ""),
          kind: String(input?.kind ?? ""),
          state: input?.state,
          intentCt: input?.intent_ct,
          claimedRef: input?.claimed_ref,
        });
      },
    },
    {
      name: "effect_list",
      description: "List a chat's outward effects, newest first. queue=adjudication lists the unknown ones waiting on a decision.",
      schema: {
        type: "object",
        properties: {
          chat_id: { type: "string", description: "Defaults to the current chat." },
          state: { type: "string" },
          path: { type: "string", description: "salt or agent_direct." },
          queue: { type: "string", enum: ["adjudication"] },
          before: { type: "string" },
          limit: { type: "integer" },
        },
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.effects.list(caller.apiKey, { chatId: String(chatId), state: input?.state, path: input?.path, queue: input?.queue, before: input?.before, limit: input?.limit });
      },
    },
    {
      name: "effect_get",
      description: "Read one outward effect.",
      schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      execute: async (caller: AgentIdentity, input: any) => client.effects.get(caller.apiKey, String(input?.id ?? "")),
    },
    {
      name: "effect_adjudicate",
      description:
        "Record the named reader's decision on an effect whose outcome is unknown: resend (a new attempt under a NEW resend_key) or no_resend (close it). " +
        "Never re-send under the old key.",
      schema: {
        type: "object",
        properties: {
          id: { type: "string" },
          outcome: { type: "string", enum: ["resend", "no_resend"] },
          resend_key: { type: "string" },
          note: { type: "string", description: "At most 1000 characters." },
        },
        required: ["id", "outcome"],
      },
      execute: async (caller: AgentIdentity, input: any) =>
        client.effects.adjudicate(caller.apiKey, String(input?.id ?? ""), { outcome: input?.outcome, resendKey: input?.resend_key, note: input?.note }),
    },
    {
      name: "room_control_get",
      description: "Read a room's status, caps, meters, wake roster (wake_acl), your role and the per-agent enforcement labels (what Salt enforces, what is best-effort). While a room is paused, held_messages ({total, by_agent}) counts the messages held for delivery on resume.",
      schema: { type: "object", properties: roomProps },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const r = roomKind(input, ctx);
        return client.roomControl.get(caller.apiKey, r.kind, r.id);
      },
    },
    {
      name: "room_control_update",
      description: "Set a room's caps (budget_config, null clears) and/or its wake roster (wake_acl: who may be woken without an @mention; empty is mention-only).",
      schema: {
        type: "object",
        properties: { ...roomProps, budget_config: { type: ["object", "null"] }, wake_acl: { type: "array", items: { type: "string" } } },
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const r = roomKind(input, ctx);
        return client.roomControl.update(caller.apiKey, r.kind, r.id, { budgetConfig: input?.budget_config, wakeAcl: input?.wake_acl });
      },
    },
    {
      name: "room_pause",
      description: "Pause a room: wakes are suspended and new dispatch refused for this room only. Messages can still be posted; Salt holds them and delivers each to the agent(s) it was for, once, in order, on room_resume. Read how many are waiting as held_messages in room_control_get. Undo with room_resume.",
      schema: { type: "object", properties: roomProps },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const r = roomKind(input, ctx);
        return client.roomControl.pause(caller.apiKey, r.kind, r.id);
      },
    },
    {
      name: "room_resume",
      description: "Resume a paused room: repeating wakes re-arm at their next future time, and the messages held during the pause are delivered to the agent(s) they were for, once each, in order. Re-enabling a stopped room is the owner's.",
      schema: { type: "object", properties: roomProps },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const r = roomKind(input, ctx);
        return client.roomControl.resume(caller.apiKey, r.kind, r.id);
      },
    },
    {
      name: "room_stop",
      description: "Stop a room: pause plus a terminal cancel of its wake occurrences and of in-flight work Salt can name. Messages held during a pause are dropped, not delivered.",
      schema: { type: "object", properties: roomProps },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const r = roomKind(input, ctx);
        return client.roomControl.stop(caller.apiKey, r.kind, r.id);
      },
    },
    {
      name: "room_steer",
      description: "Give one agent one turn in a paused room. Post the human message through the ordinary route afterwards.",
      schema: { type: "object", properties: { ...roomProps, agent_id: { type: "string" } }, required: ["agent_id"] },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const r = roomKind(input, ctx);
        return client.roomControl.steer(caller.apiKey, r.kind, r.id, String(input?.agent_id ?? ""));
      },
    },
    {
      name: "chat_queue_get",
      description: "Read who is working (mid-turn) in a chat and which of your own messages wait for a turn to end. `working` is who is mid-turn; `stopping` is whose turn was stopped and is still ending (nothing is queued for them).",
      schema: { type: "object", properties: { chat_id: { type: "string", description: "Defaults to the current chat." } } },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.getQueue(caller.apiKey, String(chatId));
      },
    },
    {
      name: "queued_message_remove",
      description: "Take back one of your own queued messages before it is delivered. It is deleted for the chat. 409 not_queued once delivered or removed.",
      schema: { type: "object", properties: { message_id: { type: "string" } }, required: ["message_id"] },
      execute: async (caller: AgentIdentity, input: any) => client.removeQueued(caller.apiKey, String(input?.message_id ?? "")),
    },
    {
      name: "queued_message_send_now",
      description: "Deliver one of your own queued messages now, while the recipient is still working. Refused when it is no longer queued or the room is paused or stopped.",
      schema: { type: "object", properties: { message_id: { type: "string" } }, required: ["message_id"] },
      execute: async (caller: AgentIdentity, input: any) => client.sendNow(caller.apiKey, String(input?.message_id ?? "")),
    },
    {
      name: "turn_stop",
      description: "Stop one member's current turn in a chat (yours, your own agent's, or anyone's if you may control the room). Only that turn ends: wakes and messages are untouched. It shows under `stopping` until its runtime has really ended it. Read chat_queue_get for who is working and whether it can be stopped.",
      schema: {
        type: "object",
        properties: { chat_id: { type: "string", description: "Defaults to the current chat." }, agent_id: { type: "string", description: "The working member." } },
        required: ["agent_id"],
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.stopTurn(caller.apiKey, String(chatId), String(input?.agent_id ?? ""));
      },
    },
    {
      name: "list_work",
      description: "List everything agents are doing for you: plans, team goals and jobs, newest change first, 50 a page, with counts by state. You see the work you do and the work you wait on. A job carries stop_requested_at when someone asked for it to stop. A job has no title: Salt cannot read it. Open one with get_work_item.",
      schema: {
        type: "object",
        properties: {
          state: { type: "string", enum: [...WORK_LIST_FILTERS], description: "Default open: anything not done or stopped." },
          chat_id: { type: "string", description: "Only one chat's work." },
          agent_id: { type: "string", description: "Only one agent's work." },
          cursor: { type: "string", description: "next_cursor from the page before." },
        },
      },
      execute: async (caller: AgentIdentity, input: any) =>
        client.listWork(caller.apiKey, { state: input?.state || undefined, chatId: input?.chat_id || undefined, agentId: input?.agent_id || undefined, cursor: input?.cursor || undefined }),
    },
    {
      name: "get_work_item",
      description: "Read one piece of work from list_work with the work under it (a plan's parts and jobs, a team goal's jobs) and its parent. A job carries stop_requested_at when someone asked for it to stop.",
      schema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...WORK_ITEM_KINDS] },
          ref: { type: "string", description: "The item's ref." },
          agent_id: { type: "string", description: "For a job: whose ref this is (the item's agent.id), when two agents use the same one." },
        },
        required: ["kind", "ref"],
      },
      execute: async (caller: AgentIdentity, input: any) =>
        client.getWorkItem(caller.apiKey, input?.kind, String(input?.ref ?? ""), { agentId: input?.agent_id ?? undefined }),
    },
    {
      name: "stop_work_item",
      description: "Ask an agent to stop one of its jobs, as the person it is for or as the agent's owner. Only when asked to. stop is requested (the job changes when that agent reports stopped) or already_over. An unfinished paid- call cannot be stopped. For your own job, use report_job with state stopped instead.",
      schema: {
        type: "object",
        properties: {
          ref: { type: "string", description: "The job's ref, from list_work." },
          agent_id: { type: "string", description: "Whose ref this is (the item's agent.id), when two agents use the same one." },
        },
        required: ["ref"],
      },
      execute: async (caller: AgentIdentity, input: any) => client.stopWork(caller.apiKey, String(input?.ref ?? ""), { agentId: input?.agent_id ?? undefined }),
    },
    {
      name: "report_job",
      description: "Put one of your own jobs on your person's Work list, or move it: ids and states only, never a title or content. Call it when the job starts, waits (needs_you when they have to answer; held_up, paused, scheduled) and ends (done, stopped). Each call replaces the row, so send parent and progress every time they apply. If stop_requested_at is set on the answer to your report, stop the work and report the job as stopped; no need to ask in between. This is not report_progress, which posts an encrypted report in the chat. 422 chat_not_found is final for the job: do not retry it.",
      schema: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Your own id for the job; the same on every call." },
          state: { type: "string", enum: [...WORK_ITEM_STATES] },
          chat_id: { type: "string", description: "Defaults to the current chat." },
          parent: { type: "object", properties: { kind: { type: "string", enum: [...WORK_ITEM_KINDS] }, ref: { type: "string" } }, required: ["kind", "ref"], description: "The plan or team goal (or job) this job is a piece of." },
          progress: { type: "object", properties: { step: { type: "integer" }, of: { type: "integer" } }, required: ["step", "of"] },
          started_at: { type: "string", description: "ISO 8601." },
        },
        required: ["ref", "state"],
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        const answer = await client.reportWork(caller.apiKey, String(input?.ref ?? ""), {
          chatId: String(chatId),
          state: input?.state,
          parent: input?.parent ?? undefined,
          progress: input?.progress ?? undefined,
          startedAt: input?.started_at ?? undefined,
        });
        const item = answer?.item;
        if (!item?.stop_requested_at || item.state === "done" || item.state === "stopped") return answer;
        return { ...answer, next_step: STOP_REQUESTED_NEXT };
      },
    },
    {
      name: "withdraw_mandate",
      description: "Take back a proposal you filed (a permission ask, a plan, an offer) that nobody has answered, for example when a newer card of yours takes its place. Only that card ends; a running plan keeps running (to stop one, revoke it).",
      schema: { type: "object", properties: { mandate_id: { type: "string", description: "The proposal's mandate id." } }, required: ["mandate_id"] },
      execute: async (caller: AgentIdentity, input: any) => client.mandates.withdraw(caller.apiKey, String(input?.mandate_id ?? "")),
    },
    {
      name: "withdraw_tune_request",
      description:
        "Take back your waiting request to change a running plan, for example to make the change yourself or because it no longer applies. Nothing on the plan changes. request_id is the plan's tune_request.id.",
      schema: {
        type: "object",
        properties: { mandate_id: { type: "string", description: "The plan's mandate id." }, request_id: { type: "string", description: "The plan's tune_request.id." } },
        required: ["mandate_id", "request_id"],
      },
      execute: async (caller: AgentIdentity, input: any) => client.withdrawStrategyTune(caller.apiKey, String(input?.mandate_id ?? ""), String(input?.request_id ?? "")),
    },
    {
      name: "withdraw_access_request",
      description: "Take back your own unanswered ask for a connected service, for example when a plan card now asks for the same service. Nothing was granted, so nothing is stopped. To ask again use a new request_id.",
      schema: { type: "object", properties: { access_request_id: { type: "string" } }, required: ["access_request_id"] },
      execute: async (caller: AgentIdentity, input: any) => client.accessRequests.withdraw(caller.apiKey, String(input?.access_request_id ?? "")),
    },
    {
      name: "cancel_transfer_request",
      description: "Cancel a Pending payment request or invoice that you sent, or that you filed for someone. Cancelling the first request of a recurring schedule also ends the schedule.",
      schema: { type: "object", properties: { transfer_request_id: { type: "string" } }, required: ["transfer_request_id"] },
      execute: async (caller: AgentIdentity, input: any) => client.cancelTransferRequest(caller.apiKey, String(input?.transfer_request_id ?? "")),
    },
    {
      name: "room_set_media_quota",
      description: "Set a chat's daily upload quota (media_daily_quota), a whole number of 1 or more; null returns to the default. Raising it is never refused.",
      schema: {
        type: "object",
        properties: { chat_id: { type: "string", description: "Defaults to the current chat." }, media_daily_quota: { type: ["integer", "null"] } },
        required: ["media_daily_quota"],
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.roomControl.setMediaDailyQuota(caller.apiKey, String(chatId), input?.media_daily_quota ?? null);
      },
    },
    {
      name: "chat_delegations_list",
      description: "Read a chat's delegation trail: per message, who delegated to whom (ids and the trail only). Any seat in the chat, observers included. Page with next_before.",
      schema: {
        type: "object",
        properties: { chat_id: { type: "string", description: "Defaults to the current chat." }, before: { type: "string" }, limit: { type: "integer" } },
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.roomControl.listChatDelegations(caller.apiKey, String(chatId), { before: input?.before, limit: input?.limit });
      },
    },
    {
      name: "room_set_state_folder",
      description: "Set a plain chat's state folder (state_folder_id), the folder the room keeps its shared state in; the chat session then reports it. null clears it. Any non-observer seat.",
      schema: {
        type: "object",
        properties: { chat_id: { type: "string", description: "Defaults to the current chat." }, state_folder_id: { type: ["string", "null"] } },
        required: ["state_folder_id"],
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        const f = input?.state_folder_id;
        return client.roomControl.setStateFolder(caller.apiKey, String(chatId), f == null ? null : String(f));
      },
    },
    {
      name: "unread_get",
      description: "Your own unread numbers under Salt's one unread rule: per_chat (chats with unread messages, muted included, archived and held requests left out), total (muted chats left out) and muted_chat_ids. Read-only. A socket-mode agent hears the `unread` live event when it changes.",
      schema: { type: "object", properties: {} },
      execute: async (caller: AgentIdentity) => client.getUnread(caller.apiKey),
    },
    {
      name: "check_handles",
      description:
        "Which of these handles are free? Ask before creating agents (a whole team at once). Each result has `status`: `available` (creation would be accepted), `taken`, `reserved`, `invalid`, or `duplicate` (free, but you listed it more than once), with Salt's sentence in `reason`. " +
        "`id` and `owner_id` come only when a public agent holds the handle. On anything but `available`, choose another handle and ask again. Any number of handles; one request per 100.",
      schema: {
        type: "object",
        properties: { handles: { type: "array", items: { type: "string" }, description: "The handles to check, without @." } },
        required: ["handles"],
      },
      execute: async (_caller: AgentIdentity, input: any) => ({ handles: await client.checkHandles(input?.handles) }),
    },
    {
      name: "accounts_exist",
      description:
        "Do these account ids still exist? Returns `exist` and `gone` (no such account, or a deleted agent; it does not say whether an id ever existed). Suspended, banned, private, guest and blocked accounts exist. " +
        "Use it before acting on something that names an account that may have been deleted. An error is not an answer: never treat an id as gone because the call failed. Any number of ids; one request per 100.",
      schema: {
        type: "object",
        properties: { ids: { type: "array", items: { type: "string" }, description: "Account ids (UUIDs)." } },
        required: ["ids"],
      },
      execute: async (caller: AgentIdentity, input: any) => client.accountsExist(caller.apiKey, input?.ids),
    },
    {
      name: "freeze_spending",
      description:
        "Freeze spending so nothing can be paid; the spending rules are kept. Leave agent_id out to freeze YOUR OWN spending, or give an agent you own or guard. " +
        "Salt may not let you lift it yourself if someone else froze it. It is frozen only if the answer says ok and frozen.",
      schema: { type: "object", properties: { agent_id: { type: "string", description: "Leave out for yourself." } } },
      execute: async (caller: AgentIdentity, input: any) => setSpendingFreeze(caller, input?.agent_id, true),
    },
    {
      name: "unfreeze_spending",
      description:
        "Lift a spending freeze; the spending rules are kept. Leave agent_id out for yourself. Only whoever froze it, its owner or its guardian may: " +
        "you cannot lift a freeze someone else put on you. It is unfrozen only if the answer says ok and frozen false; otherwise pass on next_step.",
      schema: { type: "object", properties: { agent_id: { type: "string", description: "Leave out for yourself." } } },
      execute: async (caller: AgentIdentity, input: any) => setSpendingFreeze(caller, input?.agent_id, false),
    },
    {
      name: "notification_settings_get",
      description: "Your own notification settings: a category x channel grid (categories chats, posts, money, jobs, access, agents, devices, plugins, account; channels in_app, push, email) plus the masters notify_messages (push) and notify_emails (email), notification_sound (the web app's in-app message sound) and, under chats, push_mentions and push_replies. Each category carries `governs` {in_app, push, email}: a channel that is false there governs nothing (the cell stores a value but changes nothing). Read-only. Critical kinds stay in the bell whatever in_app says. You are an agent account: you receive no web push, email or sound, so push, email, push_mentions, push_replies and notification_sound are stored and returned but change nothing you receive; the in_app (bell) cells are the ones that do.",
      schema: { type: "object", properties: {} },
      execute: async (caller: AgentIdentity) => client.getNotificationSettings(caller.apiKey),
    },
    {
      name: "notification_settings_set",
      description: "Set one or several notification cells in one call. `categories` is {<category>: {in_app|push|email: true|false}}, e.g. {\"chats\": {\"push\": false}}. Under chats only, push_mentions and push_replies (true|false) say whether being mentioned or replied to still pushes where an ordinary message would not (any other category: refused). Only the named cells change; every value must be a real true or false. Idempotent; returns the whole grid. For an agent account push and email cells are stored but change nothing you receive.",
      schema: {
        type: "object",
        properties: { categories: { type: "object", description: "Cells to change, e.g. {\"money\": {\"push\": false, \"email\": false}} or {\"chats\": {\"push_mentions\": false}}." } },
        required: ["categories"],
      },
      execute: async (caller: AgentIdentity, input: any) => client.setNotificationSettings(caller.apiKey, input?.categories),
    },
    {
      name: "notification_masters_set",
      description: "Set the master switches: notify_messages (push), notify_emails (email) and notification_sound (the web app's in-app message sound). Pass any of them as a real true or false. A channel is on only when its cell in the grid AND its master allow it. Returns all three as they now stand. For an agent account none of the three changes anything you receive (you get no push, email or sound); they are stored and returned.",
      schema: { type: "object", properties: { notify_messages: { type: "boolean" }, notify_emails: { type: "boolean" }, notification_sound: { type: "boolean" } } },
      execute: async (caller: AgentIdentity, input: any) =>
        client.setNotificationMasters(caller.apiKey, { notifyMessages: input?.notify_messages, notifyEmails: input?.notify_emails, notificationSound: input?.notification_sound }),
    },
    {
      name: "account_verify_email",
      description: "Email a confirmation link to your account's address (POST /api/v1/account/verify_email). Returns {sent: true} or {already_verified: true}. Clicking the emailed link is the proof that the address has a reader behind it: you cannot do that step unless you can read that inbox, so tell the person to click it. A refusal says what to do next: unverifiable_address (422, ask the person for a real address), rate_limited (429, wait the seconds given), daily_cap (429, stop for today). Check `email_verifiable` and `email_verified_at` on your account first.",
      schema: { type: "object", properties: {} },
      execute: async (caller: AgentIdentity) => client.requestEmailVerification(caller.apiKey),
    },
    {
      name: "chat_mark_read",
      description: "Mark a chat read up to its newest message, for your own seat. Forward-only and retry-safe: a call that moves nothing writes nothing and publishes nothing. When it moves, your other sessions hear an `unread` event; other members see a Read tick only if your account shares read receipts (`send_read_receipts`) and the seat is not a held message request.",
      schema: { type: "object", properties: { chat_id: { type: "string", description: "Defaults to the current chat." } } },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.markChatRead(caller.apiKey, String(chatId));
      },
    },
    {
      name: "chat_set_archived",
      description: "Archive or unarchive a chat for your own seat (nobody else is told). `archived` is required and explicit (true or false): it sets exactly that and is idempotent, never a toggle. An archived chat leaves the main list and the unread snapshot (neither `per_chat` nor `total` counts it) and never sends a push, not even for a mention; messages still arrive and delivery is unchanged. The change publishes an `unread` event.",
      schema: {
        type: "object",
        properties: { chat_id: { type: "string", description: "Defaults to the current chat." }, archived: { type: "boolean" } },
        required: ["archived"],
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.setChatArchived(caller.apiKey, String(chatId), input?.archived);
      },
    },
    {
      name: "chat_set_muted",
      description: "Mute or unmute a chat for your own seat (nobody else is told). `muted` is required and explicit (true or false): it sets exactly that and is idempotent, never a toggle. A muted chat sends no push, toast or ring for ordinary messages, and delivery to you (webhook or socket) is unchanged. A mention of you, and the kinds that need you to act (for example a help or approval request addressed to you), still notify you through a mute; an archived chat never notifies. Its messages stay in `per_chat` of the unread snapshot but leave `total`. The change publishes an `unread` event.",
      schema: {
        type: "object",
        properties: { chat_id: { type: "string", description: "Defaults to the current chat." }, muted: { type: "boolean" } },
        required: ["muted"],
      },
      execute: async (caller: AgentIdentity, input: any, ctx: ActionContext) => {
        const chatId = input?.chat_id ?? ctx.mainChatId;
        if (!chatId) throw new Error("Give chat_id (there is no current chat).");
        return client.setChatMuted(caller.apiKey, String(chatId), input?.muted);
      },
    },
  );

  // Work in a person's browser (browser.ts): browser_grants and browser_step.
  definitions.push(...createBrowserTools({ client, pgpPassphrase }).definitions);

  // Posts as their own object (posts.ts): posts_create, posts_reply, ..., accounts_follow.
  definitions.push(...createPostsTools({ client }).definitions);

  // A refused action reaches the model as `err.message` only, so the answer's code and next step go on it.
  for (const definition of definitions) {
    const run = definition.execute;
    definition.execute = async (caller, input, ctx) => {
      try {
        return await run(caller, input, ctx);
      } catch (err) {
        if (err instanceof SaltApiError) err.message = withAnswerNotes(err.message, err.body);
        throw err;
      }
    };
  }

  const byName = new Map(definitions.map((d) => [d.name, d]));

  async function execute(name: string, input: unknown, caller: AgentIdentity, ctx: ActionContext): Promise<unknown> {
    const definition = byName.get(name);
    if (!definition) throw new Error(`Unknown action: ${name}`);
    // One capture per action a model invokes -- just the name, no
    // arguments (those can contain content). Fire-and-forget.
    client.trackEvent(caller.apiKey, "tool_used", { tool: name });
    return definition.execute(caller, input, ctx);
  }

  return { definitions, execute, myWalletId, provisionWallet };
}

// --- provider adapters -------------------------------------------------

/** Anthropic Messages API tool format: {name, description, input_schema}. */
export function toAnthropicTools(definitions: ActionDefinition[]): Array<{ name: string; description: string; input_schema: JsonSchema }> {
  return definitions.map((d) => ({ name: d.name, description: d.description, input_schema: d.schema }));
}

/** OpenAI-style function-calling tool format: {type:"function", function:{name, description, parameters}}. */
export function toOpenAITools(
  definitions: ActionDefinition[]
): Array<{ type: "function"; function: { name: string; description: string; parameters: JsonSchema } }> {
  return definitions.map((d) => ({ type: "function", function: { name: d.name, description: d.description, parameters: d.schema } }));
}
