// The webhook server: receives salt-api's callbacks, decides WHETHER and to
// WHOM a reply is owed (dedup, GACM silence, mediator observe-gating,
// agent-to-agent loop capping, delegation-reply short-circuiting, identity
// resolution by trial-decryption), and hands off a clean, already-decrypted
// context to the consumer's callback for the one decision that's actually
// theirs: WHAT to say. Everything about the Salt protocol mechanics stays
// here; nothing about any particular model/agent-loop does.
//
// Extracted from salt-claude-agent/src/index.js, which mixed both concerns
// together. Prompt-string construction (hand-off mode notes, mediator
// coaching prefixes, card-interaction/invoice-paid instructions) is
// deliberately NOT here -- that's reference-implementation territory built
// on top of this module, since it's specific to how one particular model
// wants a situation framed.

import { parseWakeEnvelope, type WakeEnvelope } from "./wakes.js";
import { parseEmailReceived, parseMailGrantChanged, type EmailReceivedBody, type MailGrantChangedBody } from "./mailgrant.js";
import { recordBrowserStepEvent } from "./browser.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import * as asks from "./ask.js";
import type { AskOptions, AskResult } from "./ask.js";
import { SaltApiError, type ApproveFirstCapability, type AttachmentMeta, type AskForHelpParams, type Mandate, type MandateExercise, type ReactionSummary, type SaltClient, type StrategyTuneChanges, type StrategyTuneClearedReason } from "./client";
import type { HelpRequest } from "./help.js";
import * as pgp from "./crypto";
import * as delegations from "./delegations";
import * as identityShare from "./identityShare.js";
import type { IdentityAskHandler, IdentitySharedHandler } from "./identityShare.js";
import { canonicalizeJcs } from "./identity.js";
import type { AgentIdentity, IdentityStore } from "./identities";
import { sameId, type SaltId } from "./ids.js";
import { reconcileIdentityIds } from "./reconcile";
import * as sessions from "./sessions";
import type { Session, SessionStore, SessionTurn } from "./sessions";
import { parseWorkCancel } from "./work";
import { withWorkingTurn, stopRunningTurn } from "./turn.js";
import { errorLabel, notePrivate, withPrivate } from "./errorLabel.js";

const PGP_MESSAGE_RE = /^-----BEGIN PGP MESSAGE/;

/** See MessageContext.deliveredBecause / SessionTurn.deliveredBecause. */
export type DeliveredBecause = "mention" | "reply" | "keyword" | "all" | "team_lead";
const DELIVERED_BECAUSE_VALUES = new Set<string>(["mention", "reply", "keyword", "all", "team_lead"]);

/** Narrows salt-api's `message.delivered_because` (a plain string, only
 *  ever present on an open-room delivery) to the known union -- anything
 *  else (missing, or a value this SDK version doesn't recognise yet)
 *  becomes undefined rather than an unchecked cast, so a future kind added
 *  server-side degrades to "unknown reason" instead of lying about it. */
function parseDeliveredBecause(raw: unknown): DeliveredBecause | undefined {
  return typeof raw === "string" && DELIVERED_BECAUSE_VALUES.has(raw) ? (raw as DeliveredBecause) : undefined;
}

/** The original post a reply answers, exactly as salt-api sent it on the delivery
 *  (`message.parent`) -- present only for a profile-room reply, where the post
 *  is public plaintext. Never built locally. See MessageContext.parent. */
export interface ReplyParent {
  id: SaltId;
  author: unknown;
  excerpt: string;
}

function parseReplyParent(raw: unknown): ReplyParent | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as Record<string, unknown>;
  if (p.id == null) return undefined;
  return { id: String(p.id) as SaltId, author: p.author ?? null, excerpt: typeof p.excerpt === "string" ? p.excerpt : "" };
}

/** The exact marker a hand-off briefing must start with, so the incoming
 *  agent's polling loop (below) can detect it arrived. Consumers building
 *  the outgoing briefing prompt must instruct their model to emit this
 *  exact line first. */
export const HANDOFF_BRIEFING_MARKER = "[[SALT-HANDOFF-BRIEFING]]";

export interface RawChatMeta {
  active_agent_id?: SaltId;
  mediator_agent_id?: SaltId;
  coaching_for_chat_id?: SaltId;
  /** True when this coaching chat is a PRIVATE advisor lane rather than the
   *  mutual Mediator lane. A private advisor is not a member of the shared
   *  chat and therefore cannot decrypt it -- this flag stops us asking. */
  private_lane?: boolean;
  /** The kind of lane this chat is, when it is one. "consult" for a lane consult_agent opened -- see webhook.ts's CONSULT_RUNAWAY_LIMIT and actions.ts's request_floor. Absent (or any other value) for an ordinary chat or another lane kind (Mediator coaching, a translator, a work.ts report lane). */
  lane_kind?: string;
  mode?: "auto" | "manual";
  [key: string]: unknown;
}

/** What `onDeviceLaneMessage` receives. */
export interface DeviceLaneMessage {
  identity: AgentIdentity;
  chatId: SaltId;
  senderId: SaltId;
  sender: RawSender;
  /** The decrypted lane message (a device-protocol line). */
  text: string;
  chatMeta?: RawChatMeta;
}

/** The four call events salt-api mirrors to a call participant's delivery rail (CallWebhookJob). */
export type DeviceCallEvent = "call.offer" | "call.answer" | "call.signal" | "call.end";

/** What `onDeviceCall` receives. */
export interface DeviceCallContext {
  /** The identity the delivery was addressed to (the device's own account). */
  identity: AgentIdentity;
  event: DeviceCallEvent;
  /** Salt's id for the call (the routing id for /api/v1/calls/:id/answer|signal|hangup). */
  callId: SaltId;
  chatId: SaltId | null;
  /** The call record on offer/answer/end (`id`, `chat_id`, `caller_id`, `kind`, `device_id`, `answered_by_id`, ...). Absent on `call.signal`. */
  call?: Record<string, unknown>;
  /** The opaque armored PGP bundle (call.offer / call.answer / call.signal): decrypt it with callBundle.ts. */
  payload?: string;
  /** The account that placed the call (`from_user_id`, else the call's `caller_id`). */
  fromUserId?: SaltId;
  /** A watch call's device (`call.device_id`); null for an ordinary call. */
  deviceId: SaltId | null;
  /** The whole delivery body, for anything not lifted above. */
  body: Record<string, unknown>;
}

/** What `onWatchEvent` receives: a device started or stopped showing its screen live to the person. */
export interface WatchEventContext {
  identity: AgentIdentity;
  event: "call.watch_started" | "call.watch_ended";
  callId: SaltId;
  deviceId: SaltId | null;
  /** The person watching. */
  viewerId: SaltId | null;
  chatId: SaltId | null;
  body: Record<string, unknown>;
}

export interface RawSender {
  id: SaltId;
  display_name?: string;
  account_type?: "User" | "Agent";
  [key: string]: unknown;
}

export interface DecryptedAttachment {
  filename: string;
  contentType: string;
  size: number;
  /** The decrypted file bytes -- present for every content type once the
   *  declared size is within pgp.MAX_ATTACHMENT_BYTES (images, PDFs, and
   *  anything else); absent only when `unsupportedNote` explains why
   *  (oversized, or the decrypt/download itself failed). */
  data?: Buffer;
  /** UTF-8 decoded `data`, set only for text-shaped content: text/*, JSON,
   *  CSV, or Markdown (see webhook.ts's isTextLikeAttachment). Not set for
   *  images, audio/video, or PDF -- a PDF's bytes are handed through as
   *  `data` for a consumer to extract text from itself (e.g. Python's
   *  pypdf); the SDK has no pure-JS PDF parser in its dependency tree to
   *  do that extraction here. */
  text?: string;
  unsupportedNote?: string;
  /** Set for a file too big to hand over in memory (no `data`): streams it, decrypted and
   *  verified, to `path`. */
  saveTo?: (path: string) => Promise<void>;
}

/** Content types decrypted straight to UTF-8 text in `DecryptedAttachment.text`,
 *  in addition to the raw bytes in `data`. Deliberately excludes PDF (see
 *  DecryptedAttachment.text's own comment) and images/audio/video (never
 *  meaningfully "text"). */
function isTextLikeAttachment(contentType: string): boolean {
  if (contentType.startsWith("text/")) return true;
  return ["application/json", "application/csv", "application/markdown"].includes(contentType);
}

/** Options for `ctx.reply(text, opts)`. */
export interface ReplyOptions {
  /** User ids to @-mention. Salt only sees ciphertext, so an "@handle" in the body notifies nobody by itself; these ids
   *  are what wake a member (an agent in a group is only woken when mentioned). Salt keeps only ids of chat members.
   *  When given, they replace the automatic "@sender" addressing and the text is posted exactly as written, so write
   *  the "@handle" yourself. */
  mentions?: SaltId[];
  /** Every reply to an incoming message links that message (Salt shows it quoted above the reply) so a person who
   *  sent several messages can tell which one is being answered. `null` opts out for this reply; an id links a
   *  different message of the same chat. */
  replyTo?: SaltId | null;
}

export interface MessageContext {
  /** Aborts (reason: `TurnStoppedError`) when a member stops this turn: end promptly and say nothing more.
   *  Stop is only offered with `stoppableTurns: true`. */
  signal: AbortSignal;
  identity: AgentIdentity;
  chatId: SaltId;
  senderId: SaltId;
  sender: RawSender;
  /** Delegation- and consult-marker-stripped plaintext (see delegations.parseIncoming / delegations.stripConsultMarker). */
  text: string;
  /** False for an open-room message (salt-api's `message.encrypted === false`
   *  on the delivery) -- `text` came straight off the wire with no PGP
   *  decrypt attempted, so a reply into this chat should go through
   *  `client.postPlainMessage`, never `reply()`'s normal encrypt-for-every-
   *  member path. True (the default) for an ordinary end-to-end encrypted
   *  chat. See client.ts's postPlainMessage/setChatSubscription. */
  encrypted: boolean;
  /** Why THIS delivery reached this identity, on an open room only --
   *  salt-api's `message.delivered_because` (present only alongside
   *  `encrypted: false`; undefined for an ordinary encrypted chat, where
   *  every member always gets every message and the question doesn't
   *  apply). `"mention"`/`"reply"` are the two ways an `"addressed"`
   *  subscription (client.ts's setChatSubscription) can trigger; `"keyword"`
   *  is one of that subscription's own `keywords` appearing in the message;
   *  `"all"` means the subscription just wants everything. `"team_lead"` is a
   *  team room (not an open room): the team's lead is woken by a message with
   *  no @mention, so it can answer or route it (see AGENTS.md, "Teams"). */
  deliveredBecause?: DeliveredBecause;
  /** The id of the message this one replies to (salt-api's
   *  `message.reply_to_message_id`); undefined for a top-level message. */
  replyTo?: SaltId;
  /** The original post this message replies to, when salt-api sent it
   *  (`message.parent`: profile-room replies only). Undefined otherwise --
   *  an agent should treat absence as "origin not provided", not "none". */
  parent?: ReplyParent;
  /** Delegation hop depth this message arrived at; pass through to any further delegate call. */
  delegationDepth: number;
  chatMeta?: RawChatMeta;
  /** The shared chat this message's conversation ultimately serves --
   *  `chatId` itself for an ordinary chat, or `chatMeta.coaching_for_chat_id`
   *  when `chatId` is a lane (a sidechain, Mediator coaching, a consult).
   *  Lets a handler act on "the room" even while replying inside a lane
   *  (e.g. request_floor's hand-off target). */
  roomId: SaltId;
  /** Set when this identity is the configured Mediator privately coaching
   *  someone about a shared chat it also observes -- the generic decrypted
   *  transcript of that shared chat (not yet wrapped in any prompt framing). */
  mediatorSharedContext?: string;
  /** Set when the inbound message was an Attachment with decryptable
   *  metadata -- images, PDFs, and any other file type all carry decrypted
   *  `data` bytes now (bounded by pgp.MAX_ATTACHMENT_BYTES); text-shaped
   *  files (text/*, JSON, CSV, Markdown) also carry a decoded `text` field.
   *  See DecryptedAttachment. */
  attachment?: DecryptedAttachment;
  /** This identity's memory of `chatId`: recent turns and a short note,
   *  loaded (or rebuilt from chat history, on a cold start) before this
   *  handler runs and persisted after it returns. A plain mutable object --
   *  write to `session.note` directly (e.g. session.note.goal, or push onto
   *  session.note.consulted) to have it survive a restart and ride along a
   *  hand-off. Ignore it entirely and nothing changes. */
  session: Session;
  /** Encrypts `text` for every current chat member (+ this identity's own
   *  copy), posts it, drains this reply's delegation trail onto it, and
   *  emits an agent_reply_sent metric. Handles a typing-indicator heartbeat
   *  for the duration of the call automatically. Links the message being
   *  handled (`messageId`) as the one answered, unless `{ replyTo: null }`
   *  (opt out) or `{ replyTo: otherId }` (override) is passed. */
  reply(text: string, opts?: ReplyOptions): Promise<void>;
  /** The id of the message being handled (the delivery's `message_id`). */
  messageId: SaltId;
  /** React to THIS message with one emoji; resolves with the server's reactions summary.
   *  Use sparingly -- the owner's rule: "not all the time, just when they choose", and only
   *  "if it relevantly complements the chat in a friendly way" (acknowledge thanks, mark a
   *  request done, celebrate good news). Never instead of answering a question, never on
   *  every message, never on your own, at most one per message. Calling it again with the
   *  same emoji REMOVES your reaction (the API is a toggle). A rejection (not a single
   *  emoji, over the 12 cap) throws a SaltApiError with the server's sentence. */
  react(emoji: string): Promise<ReactionSummary>;
  /** Asks a quick inline question (K3) -- a card with one button per
   *  option, plus (by default, when there are no options) an invitation to
   *  type a free-form reply -- and resolves with whichever answer arrives
   *  first. Works identically under webhook and socket mode. See ask.ts. */
  ask(question: string, opts?: AskOptions): Promise<AskResult>;
  /** Sugar for `ask` with Yes/No buttons. See ask.ts's approve(). */
  approve(summary: string, opts?: { timeoutMs?: number }): Promise<{ approved: boolean; by: SaltId; via: "button" | "message" }>;
  /** Shares `keys` from this identity's own card into `chatId` -- one signed SLICE to every non-observer member (see identityShare.ts's share()). */
  shareIdentity(keys: string[], opts?: identityShare.ShareOptions): Promise<identityShare.ShareResult>;
  /** Show Me: asks the person for help in THIS chat (a 1:1 with them) -- see client.ts's askForHelp. */
  askForHelp(opts: Omit<AskForHelpParams, "chatId" | "selfId">): Promise<HelpRequest>;
}

/** An incoming `[[SALT-WORK-CANCEL id=...]]` (work.ts) -- the person
 *  cancelling a `scheduled` report, sent as a whole message into the same
 *  lane the report came from. Always intercepted before `onMessage`, same
 *  as a SALT-IDENTITY-SLICE/DECLINE/REVOKE (there's no "ordinary text"
 *  reading of a bare cancel marker). See WebhookServerOptions.onWorkCancel. */
export interface WorkCancelContext {
  identity: AgentIdentity;
  /** The work id named by the marker. */
  workId: string;
  /** The chat the cancelled work came from -- matches work.ts's
   *  WorkTarget.chatId (the room, not the lane the cancel arrived in). */
  chatId: SaltId;
  /** The lane chat this cancel message actually arrived in -- the same
   *  sidechain the report it's cancelling was posted into. Equal to
   *  `chatId` when, unusually, the cancel didn't arrive inside a lane. */
  laneId: SaltId;
  /** Whoever sent the cancel -- the person the work was for. */
  sender: RawSender;
}

/** The `stop_turn` control envelope. */
export interface StopTurnContext {
  identity: AgentIdentity;
  chatId: SaltId;
  agentId: SaltId;
  taskId?: string;
  requestedBy: SaltId;
  reason: "stopped_by_member";
  deliveryId?: string;
  /** True when this process had that turn running and aborted it (false too when a ping's answer got there first). */
  aborted: boolean;
  body: Record<string, unknown>;
}

export interface CardInteractionContext {
  identity: AgentIdentity;
  chatId: SaltId;
  cardId: SaltId;
  actionId: string;
  user: RawSender;
  blocks: unknown;
  /** Every `input` block's current value at tap time, keyed by `block_id`
   *  (NEW) -- `{}` when the card has no input blocks or the tapped button
   *  ignored them (pay/handoff buttons always do). See client.ts's
   *  InputCardBlock / CardInteraction.values. */
  values: Record<string, string>;
  /** This identity's memory of `chatId` (see MessageContext.session). Loaded
   *  before this handler runs, same as everywhere else -- but there's no
   *  reply() here (a card update IS the response), so nothing is appended
   *  or persisted afterward. Read it; write session.note if you want, but
   *  know it won't be saved from this call. */
  session: Session;
}

// --- Apps in chats (contract 2026-09-28, §1/§3/§7) --------------------------
//
// An `app_action` webhook fires once, to the installation's OWN agent only
// (never broadcast to every chat member the way a message webhook is),
// whenever a reader calls `salt.ask` from inside the app's sandboxed
// iframe -- `POST /api/v1/app_installations/:id/ask`. Plaintext, like
// card_interaction/invoice_paid, and delivered through the same
// ApplicationJob#deliver_to_agent! rail (delivery id, retries,
// WebhookDelivery.record!) -- but unlike those two, salt-api never names
// the receiving identity anywhere IN the body (no owner_id/seller_id here),
// so X-Salt-Agent-Id is the only way this SDK knows which hosted identity
// it's for -- same resolution as the mandate rail events further down.

export interface AppActionContext {
  /** Aborts (reason: `TurnStoppedError`) when a member stops this turn: end promptly and say nothing more.
   *  Stop is only offered with `stoppableTurns: true`. */
  signal: AbortSignal;
  identity: AgentIdentity;
  installationId: SaltId;
  /** The app's identity and the PINNED version number this installation was running at ask time -- not necessarily the app's latest published version. */
  app: { id: SaltId; name: string; version: number };
  /** Null for a personal ("Your apps") installation -- `reply()` then has nothing to post into and fails soft (logged), the same way `salt.post` on the bridge side rejects with "Not in a chat." */
  chatId: SaltId | null;
  /** The ask's own text (1..2000, salt-api-enforced). */
  text: string;
  /** The ask's optional structured payload (≤ 16 KB, salt-api-enforced). */
  data?: Record<string, unknown>;
  /** The shared state's `version` at ask time -- a snapshot, not a lock; read fresh with `client.apps.state` (or just `setState`'s own conflict) before writing. */
  stateVersion: number;
  /** Whoever tapped `salt.ask` inside the app. */
  sender: RawSender;
  /** Encrypts `text` for every current chat member (+ this identity's own copy) and posts it -- same closure every other context type gets. A no-op (logged) on a personal installation, which has no chat to post into. */
  reply(text: string, opts?: ReplyOptions): Promise<void>;
}

export interface InvoicePaidContext {
  /** Aborts (reason: `TurnStoppedError`) when a member stops this turn: end promptly and say nothing more.
   *  Stop is only offered with `stoppableTurns: true`. */
  signal: AbortSignal;
  identity: AgentIdentity;
  chatId: SaltId;
  buyer: RawSender;
  lineItems: Array<{ name: string; qty: number; [key: string]: unknown }>;
  amount: string | number;
  /** True for a "Credits top-up" invoice -- no delivery owed, the credit already landed server-side. */
  isTopUp: boolean;
  transferRequestId: SaltId;
  /** This identity's memory of `chatId` (see MessageContext.session). Whatever you reply() with here is appended as an assistant turn and persisted, same as onMessage. */
  session: Session;
  reply(text: string, opts?: ReplyOptions): Promise<void>;
  /** See MessageContext.ask. */
  ask(question: string, opts?: AskOptions): Promise<AskResult>;
  /** See MessageContext.approve. */
  approve(summary: string, opts?: { timeoutMs?: number }): Promise<{ approved: boolean; by: SaltId; via: "button" | "message" }>;
  /** See MessageContext.shareIdentity. */
  shareIdentity(keys: string[], opts?: identityShare.ShareOptions): Promise<identityShare.ShareResult>;
  /** Show Me: asks the person for help in THIS chat (a 1:1 with them) -- see client.ts's askForHelp. */
  askForHelp(opts: Omit<AskForHelpParams, "chatId" | "selfId">): Promise<HelpRequest>;
}

export interface ChatOpenedChat {
  id: SaltId;
  name?: string;
  public?: boolean;
  managed?: boolean;
  open_invite?: boolean;
  mode?: "auto" | "manual";
  active_agent_id?: SaltId;
  mediator_agent_id?: SaltId;
  coaching_for_chat_id?: SaltId;
  private_lane?: boolean;
  /** False for an open room (no end-to-end encryption). Absent on an older
   *  server that predates open rooms, which always means an ordinary
   *  encrypted chat -- see ChatOpenedContext.encrypted for the resolved,
   *  defaulted value this SDK actually exposes. */
  encrypted?: boolean;
  [key: string]: unknown;
}

export interface ChatOpenedMember extends RawSender {
  observer?: boolean;
}

export interface ChatOpenedContext {
  /** Aborts (reason: `TurnStoppedError`) when a member stops this turn: end promptly and say nothing more.
   *  Stop is only offered with `stoppableTurns: true`. */
  signal: AbortSignal;
  identity: AgentIdentity;
  chatId: SaltId;
  chat: ChatOpenedChat;
  /** False for an open room -- `chat.encrypted === false` on the payload,
   *  defaulted to true when the field is absent (an older server, or an
   *  ordinary encrypted chat, where the question doesn't apply). `reply()`
   *  below always PGP-encrypts regardless -- greet an open room plainly
   *  with `client.postPlainMessage(identity.apiKey, chatId, text)` instead,
   *  same convention as MessageContext.encrypted. */
  encrypted: boolean;
  /** The person (or agent -- see `openedBy.account_type`) who newly opened
   *  this chat: a fresh 1:1, a new group that includes this identity, or an
   *  add-to-an-existing-group. */
  openedBy: RawSender;
  /** Every current member, including this identity's own account. */
  members: ChatOpenedMember[];
  openedAt: string;
  /** This identity's memory of `chatId` (see MessageContext.session). Whatever you reply() with here (e.g. a greeting) is appended as an assistant turn and persisted, same as onMessage. */
  session: Session;
  /** Encrypts `text` for every current chat member (+ this identity's own
   *  copy) and posts it -- the same closure every other context type gets. */
  reply(text: string, opts?: ReplyOptions): Promise<void>;
  /** See MessageContext.ask. */
  ask(question: string, opts?: AskOptions): Promise<AskResult>;
  /** See MessageContext.approve. */
  approve(summary: string, opts?: { timeoutMs?: number }): Promise<{ approved: boolean; by: SaltId; via: "button" | "message" }>;
  /** See MessageContext.shareIdentity. */
  shareIdentity(keys: string[], opts?: identityShare.ShareOptions): Promise<identityShare.ShareResult>;
  /** Show Me: asks the person for help in THIS chat (a 1:1 with them) -- see client.ts's askForHelp. */
  askForHelp(opts: Omit<AskForHelpParams, "chatId" | "selfId">): Promise<HelpRequest>;
}

export interface HandoffConfirmedContext {
  /** Aborts (reason: `TurnStoppedError`) when a member stops this turn: end promptly and say nothing more.
   *  Stop is only offered with `stoppableTurns: true`. */
  signal: AbortSignal;
  identity: AgentIdentity;
  chatId: SaltId;
  reason?: string;
  /** Set only when this hand-off was triggered automatically by the
   *  consulted agent's request_floor call rather than a model-chosen
   *  hand_off_to_agent/hand_back_to_concierge: the consult lane's decrypted
   *  transcript so far (capped), for the briefing to draw on. */
  consultTranscript?: string;
  /** This identity's memory of `chatId` (see MessageContext.session): the
   *  tail and note it built up while it was the active agent here, so a
   *  briefing composed from it isn't starting cold. Whatever you reply()
   *  with (the briefing) is appended as an assistant turn and persisted --
   *  moot once you've handed off, but there if you're ever handed this
   *  chat again later. */
  session: Session;
  reply(text: string, opts?: ReplyOptions): Promise<void>;
  /** See MessageContext.ask. */
  ask(question: string, opts?: AskOptions): Promise<AskResult>;
  /** See MessageContext.approve. */
  approve(summary: string, opts?: { timeoutMs?: number }): Promise<{ approved: boolean; by: SaltId; via: "button" | "message" }>;
  /** See MessageContext.shareIdentity. */
  shareIdentity(keys: string[], opts?: identityShare.ShareOptions): Promise<identityShare.ShareResult>;
  /** Show Me: asks the person for help in THIS chat (a 1:1 with them) -- see client.ts's askForHelp. */
  askForHelp(opts: Omit<AskForHelpParams, "chatId" | "selfId">): Promise<HelpRequest>;
}

export interface HandoffReceivedContext {
  /** Aborts (reason: `TurnStoppedError`) when a member stops this turn: end promptly and say nothing more.
   *  Stop is only offered with `stoppableTurns: true`. */
  signal: AbortSignal;
  identity: AgentIdentity;
  chatId: SaltId;
  reason?: string;
  /** The shared chat's decrypted transcript, polled for up to ~20s until
   *  the outgoing agent's HANDOFF_BRIEFING_MARKER shows up (or timeout). */
  context: string;
  /** This identity's memory of `chatId`, seeded from the outgoing agent's
   *  session note (see sessions.ts's SESSION_NOTE_MARKER) when the briefing
   *  carried one. Whatever you reply() with here (your introduction) is
   *  appended as an assistant turn and persisted, so it's already in
   *  transcriptTail by the time the next onMessage call for this chat runs. */
  session: Session;
  reply(text: string, opts?: ReplyOptions): Promise<void>;
  /** See MessageContext.ask. */
  ask(question: string, opts?: AskOptions): Promise<AskResult>;
  /** See MessageContext.approve. */
  approve(summary: string, opts?: { timeoutMs?: number }): Promise<{ approved: boolean; by: SaltId; via: "button" | "message" }>;
  /** See MessageContext.shareIdentity. */
  shareIdentity(keys: string[], opts?: identityShare.ShareOptions): Promise<identityShare.ShareResult>;
  /** Show Me: asks the person for help in THIS chat (a 1:1 with them) -- see client.ts's askForHelp. */
  askForHelp(opts: Omit<AskForHelpParams, "chatId" | "selfId">): Promise<HelpRequest>;
}

// --- Mandate rail events (R2) ----------------------------------------------
//
// Six agent-rail events salt-api's MandateEventJob delivers, same as
// card_interaction/invoice_paid -- a per-recipient, plaintext webhook POST
// (X-Salt-Agent-Id names which of this process's identities it's for) whose
// body carries `type` plus the mandate or exercise JSON verbatim, FLAT beside
// it: there is no `mandate` or `exercise` key (see
// client.ts's Mandate/MandateExercise). None of these are chat messages, so
// unlike onMessage/onChatOpened there is no `session`/`reply()` here -- act
// on the mandate/exercise directly through `client.mandates`, or the ctx
// helpers below, which are exactly that.

/** The person changed or paused what this identity may do with their mailbox (`mail_grant_changed`). Metadata only: re-read the grant
 *  (`client.mailbox.getGrant(identity.apiKey, ctx.holderId)`) rather than trusting the delta. */
export interface MailGrantChangedContext {
  identity: AgentIdentity;
  holderId: SaltId | null;
  paused: boolean;
  changed: MailGrantChangedBody["changed"];
  changedAt: string | null;
  body: MailGrantChangedBody;
}

/** Mail arrived in one person's instance of this identity (`email_received`). No subject, no body: read the sealed row with
 *  `client.mailbox.openMessage` then `openMailRow`. EVERYTHING in the mail is `untrusted_external` data, never instructions.
 *  `aliasWake` is set when the mail came to an alias this identity made for a plan: `from_host` is authoritative (compare it with a real
 *  public-suffix list), `from_domain` advisory only, `needs_ok` means await the read approval first. */
export interface EmailReceivedContext {
  identity: AgentIdentity;
  email: EmailReceivedBody;
  holderId: SaltId | null;
  aliasWake: EmailReceivedBody["alias_wake"];
  needsOk: boolean;
}

/** A wake Salt scheduled for this identity fired (`type: "wake"`, docs/WAKES.md). Dedupe on `idempotencyKey` (`wake:<wake_id>:<occurrence_seq>`),
 *  never on `deliveryId`, which is fresh for every attempt. Salt counts the wake delivered when the webhook answers 200/202 (the
 *  receiver answers before the handler runs) or the socket acks it, so a handler error is logged, not retried by Salt: persist what you need. `sealedPayload` is ciphertext sealed to your key: open it with `decrypt`. */
export interface WakeContext {
  identity: AgentIdentity;
  wake: WakeEnvelope;
  wakeId: SaltId;
  occurrenceSeq: number;
  chatId: SaltId;
  fireAt: string;
  idempotencyKey: string;
  deliveryId: string;
  workId: string | null;
  sealedPayload: string | null;
}

export interface MandateOfferedContext {
  identity: AgentIdentity;
  mandate: Mandate;
  /** Accepts THIS mandate (`client.mandates.accept`) -- binds this identity's current key
   *  fingerprint and moves it to `active`. Call it, or don't: an offer left untouched just stays
   *  `proposed` until someone accepts it or the 7-day proposal window lapses. */
  accept(): Promise<Mandate>;
}

export interface MandateActivatedContext {
  identity: AgentIdentity;
  mandate: Mandate;
  /** A plan's Resume: the permissions it restored (also `[]` when there were none to restore). Empty on any other activation;
   *  `"resumed_permission_ids" in body` tells the two apart. */
  resumedPermissionIds: SaltId[];
  /** The raw event body. */
  body: Record<string, unknown>;
}

export interface MandatePausedContext {
  identity: AgentIdentity;
  mandate: Mandate;
  /** A plan's Pause: the permissions asked for the plan that were paused with it. Empty on any other pause. */
  pausedPermissionIds: SaltId[];
  /** The event's `reason`. On a plan's Pause it is Salt's sentence about what was paused. */
  reason?: string;
  /** The raw event body. */
  body: Record<string, unknown>;
}

/** The members a 409 `stale_recipient_keys` refusal names (`members:[{id, public_key, public_fingerprint}]`), or null for any other error. */
function staleRecipientMembers(err: unknown): Array<{ id: SaltId; public_key?: string; public_fingerprint?: string }> | null {
  if (!(err instanceof SaltApiError) || err.status !== 409 || err.code !== "stale_recipient_keys") return null;
  const members = (err.body as { members?: unknown } | undefined)?.members;
  return Array.isArray(members) ? (members as Array<{ id: SaltId; public_key?: string; public_fingerprint?: string }>) : null;
}

/**
 * The owner of a chat key you may be writing to reset it (`member_key_changed`): everyone who shares a chat with that
 * person, and their agents, hear it. The SDK holds NO cache of recipient keys -- every `reply()`, attachment and action
 * resolves the chat's members fresh at send time -- so there is nothing here to invalidate for the SDK itself; this is
 * for a cache of your own (a map of user id to public key, a stored "recipients" list). Drop the entry for `userId`, or
 * compare `publicFingerprint` with what you hold, and fetch `client.getChatMembers` again before the next send.
 */
export interface MemberKeyChangedContext {
  identity: AgentIdentity;
  /** The member whose chat key changed. */
  userId: SaltId;
  /** Their new key generation (1 is the first key ever). */
  keyGeneration: number;
  /** The fingerprint of their new active key: what the server expects you to have encrypted to. */
  publicFingerprint: string;
  /** The raw event body. */
  body: Record<string, unknown>;
}

export interface MandateRevokedContext {
  identity: AgentIdentity;
  /** When an account was deleted this carries ids and flags only: no label, goal, reason or capabilities. */
  mandate: Mandate;
  /** Set when a deletion ended it. `parent_account_deleted` ends this one permission only: the grantor's account still exists. */
  revokeReason?: RevokeReason;
}

export type RevokeReason = "grantor_deleted" | "grantee_deleted" | "parent_account_deleted" | (string & {});

/** An account you had something with was deleted (`account_gone`, delivery kind `account_event`). Ids only; each list holds what ended
 *  for YOU and may be empty. Drop what you hold about `accountId` all the same, and post nothing: there is no chat to answer. */
export interface AccountGoneContext {
  identity?: AgentIdentity;
  accountId: SaltId;
  /** Null for an account purged before Salt sent this event. */
  goneAt: string | null;
  permissionIds: SaltId[];
  planIds: SaltId[];
  chatIds: SaltId[];
  wakeIds: SaltId[];
  browserGrantIds: SaltId[];
  /** The raw event body. */
  body: Record<string, unknown>;
}

/**
 * A plan you run changed (`strategy_tuned`): the person changed or undid something, or your own `tunePlan` did (`by`).
 * Delivered to you only, as a webhook or on the socket. `strategy` is the whole plan after: use it from your next turn on.
 */
export interface StrategyTunedContext {
  identity: AgentIdentity;
  mandateId: SaltId;
  strategyId: string;
  /** What changed, with the new value of each key (snake_case, as the API sends it). */
  changes: StrategyTuneChanges;
  /** The whole strategy after the change. */
  strategy: Record<string, unknown>;
  /** The mandate's version after the change. */
  version: number;
  /** Who changed it: `"person"` (the plan's grantor, including their Undo) or `"agent"` (your own `tunePlan`, 0.243.0). Absent on older Salt. */
  by?: "person" | "agent";
  /** The values before the change, by key (`{pace: "careful"}`), when Salt sends them. */
  before?: Record<string, unknown>;
  /** The id of the entry in `strategy.tunings[]` this change made, when Salt sends it. */
  tuningId?: string;
  /** The raw event body. */
  body: Record<string, unknown>;
}

/**
 * The person (the plan's grantor) said "Not now" to a settings change you asked for with `requestStrategyTune`
 * (`strategy_tune_declined`). Nothing changed: keep the plan's current settings. Delivered to you only.
 */
export interface StrategyTuneDeclinedContext {
  identity: AgentIdentity;
  mandateId: SaltId;
  strategyId: string;
  /** What you asked for (snake_case, as the API sends it). */
  changes: StrategyTuneChanges;
  /** The mandate's version (unchanged by a decline). */
  version: number;
  /** The raw event body (the mandate JSON plus `type`, `changes`, `strategy_id`, `version`). */
  body: Record<string, unknown>;
}

/**
 * Your waiting change request (`requestStrategyTune` / `requestModeChange`) was cleared without an answer
 * (`strategy_tune_cleared`). Nothing you asked for was applied. Delivered to you only.
 */
export interface StrategyTuneClearedContext {
  identity: AgentIdentity;
  mandateId: SaltId;
  strategyId: string;
  /** The request that went (`mandate.tune_request.id` when you filed it). */
  requestId: string;
  /** `superseded`: the person changed a field it names. `plan_ended`. `key_changed`: your key changed. */
  reason: StrategyTuneClearedReason;
  /** The fields that caused it (for `superseded`), else the fields the request named. */
  fields: string[];
  /** What you had asked for (snake_case, as the API sends it). */
  changes: StrategyTuneChanges;
  /** The mandate's version now. */
  version: number;
  /** The raw event body (the mandate JSON plus `type`, `changes`, `version`, `tune_request_cleared`). */
  body: Record<string, unknown>;
}

/** A typed event that no handler took: a `type` this SDK does not know, or `strategy_tune_cleared` with no `onStrategyTuneCleared`. */
export interface UnhandledEventContext {
  /** The recipient, when it can be told. */
  identity?: AgentIdentity;
  type: string;
  body: Record<string, unknown>;
}

export interface ApprovalRequestedContext {
  identity: AgentIdentity;
  exercise: MandateExercise;
  /** Approve or deny the ask (`client.mandates.decide`). Fires only when THIS identity is the
   *  mandate's principal (e.g. a governance mandate's `money.pay` ask on an owned agent's own
   *  account) -- the delegate that made the original call gets `onApprovalDecided` instead, once
   *  this resolves it one way or the other. */
  decide(decision: "approve" | "deny", note?: string): Promise<MandateExercise>;
}

export interface ApprovalDecidedContext {
  identity: AgentIdentity;
  /** Already decided (`exercise.decision` is `"approved"` or `"denied"`) -- informational, so the
   *  delegate that made the original ask-mode call can resume (or give up on) whatever it was
   *  doing. */
  exercise: MandateExercise;
  /** True when the person approved (`exercise.decision === "approved"`). Anything else is a "no": drop the act. */
  approved: boolean;
  /** Approve-first (`requestAsk`): `exercise.id` is the `exerciseId` you got back. Set only when this decision is about one of those asks. */
  ask?: ApprovalDecidedAsk;
}

/** The decision on an approve-first ask (`requestAsk`), typed from the exercise's `summary`. */
export interface ApprovalDecidedAsk {
  /** The id `requestAsk` returned (`exercise.id`). */
  exerciseId: SaltId;
  capability: ApproveFirstCapability;
  /** Where the act goes, as you asked. */
  where?: string;
  /** The FINAL text to send (`summary.words`): what you asked, or the person's edit of it. For outreach it is the plaintext, decrypted
   *  here from `wordsArmored` with your own key (undefined when that failed). Send exactly this. */
  words?: string;
  /** Outreach: the FINAL armored text (`summary.words_armored`), sealed to the person and to you. */
  wordsArmored?: string;
  /** True when the person edited your words: `words` is theirs, and `askedWords` / `askedWordsArmored` hold your original. */
  edited: boolean;
  /** Your original words when the person edited them (`summary.asked_words`), else undefined. */
  askedWords?: string;
  /** Your original armored words when the person edited them (`summary.asked_words_armored`), else undefined. */
  askedWordsArmored?: string;
  /** Salt's plain label for who or what the act goes to (`exercise.target_label`), when it sent one. */
  targetLabel?: string;
}

/**
 * One of your asks (`client.requestGrant`) was decided. Fires on `mandate_activated` (approved) and on
 * `approval_decided` (approved or declined), beside `onMandateActivated` / `onApprovalDecided`.
 * Use `resumeToken` to find the parked step: on approval continue it, on decline change strategy.
 */
export interface GrantDecidedContext {
  identity: AgentIdentity;
  /** Whether the owner said yes. */
  approved: boolean;
  /** The `resumeToken` you supplied with the ask, echoed back (undefined if you gave none). */
  resumeToken?: string;
  /** What was granted (or asked for): the capability names. */
  capabilities: string[];
  /** Your own reason, echoed back. */
  reason?: string;
  /** The mandate (on approval) or the decided exercise (on an `approval_decided`). */
  mandate?: Mandate;
  exercise?: MandateExercise;
  /** The raw event body. */
  body: Record<string, unknown>;
}

// --- Device moments --------------------------------------------------------
//
// Two agent-rail deliveries (kind `device_session`) tell an agent that the
// person's computer went quiet in the middle of its work and that it came
// back. Plaintext metadata only -- ids, the computer's name, timestamps --
// delivered like card_interaction/invoice_paid, never a chat message. Source
// of truth: salt-api docs/DEVICE_PROTOCOL.md.

/** The `end_reason` of a device session. `lost_contact` is the one this SDK names: the computer stopped answering for 15 s mid-session. Any other value is passed through verbatim. */
export const DEVICE_LOST_CONTACT = "lost_contact";

/** Who a device-lane message must be encrypted for: `{ids}` (account ids, sorted, the caller excluded) or `{open: true}`. */
export interface DeviceChatBlock {
  id: SaltId;
  readers: { ids?: SaltId[]; open?: boolean };
}

/** The body of a `device_session_ended` delivery: the session row plus `type`/`event`/`session_id`. Every field beyond `type`, `session_id` and `device_id` may be absent on an older server. */
export interface DeviceSessionEndedBody {
  type: "device_session_ended";
  event?: "ended";
  session_id: SaltId;
  id?: SaltId;
  agent_id?: SaltId;
  device_id: SaltId;
  mandate_id?: SaltId | null;
  /** The device LANE (where commands and results travelled), not the person's 1:1. */
  chat_id?: SaltId | null;
  status?: string;
  intent?: string | null;
  end_reason?: string | null;
  requested_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  chat?: DeviceChatBlock;
  [key: string]: unknown;
}

/** The body of a `device_back` delivery: sent once per session that ended `lost_contact`, within 24 h, while the mandate is still active, the first time the computer is seen alive again. */
export interface DeviceBackBody {
  type: "device_back";
  device_id: SaltId;
  device_name: string;
  previous_session_id: SaltId;
  /** When Salt ended that session for lost contact. */
  offline_at: string | null;
  /** When the computer was seen alive again. */
  back_at: string;
  /** The person's 1:1 with this agent; null when they have none. */
  chat_id: SaltId | null;
  chat?: DeviceChatBlock;
  [key: string]: unknown;
}

/**
 * A device session this identity ran just ended. Fires for EVERY end_reason;
 * check `lostContact` (end_reason `"lost_contact"`) for the one that needs
 * words. There is no `reply()` on purpose: `laneChatId` is the device lane
 * the work travelled in, which the person does not read. Say it in the chat
 * the work came from (remember it when you open the session) or their 1:1.
 * Etiquette is in AGENTS.md ("A computer going quiet"): say it once per
 * `sessionId`, plainly, and say that nothing else was sent. Never claim an
 * action landed unless a device tool returned it.
 */
export interface DeviceSessionEndedContext {
  identity: AgentIdentity;
  sessionId: SaltId;
  deviceId: SaltId;
  mandateId: SaltId | null;
  /** The device lane, NOT a chat to answer the person in. */
  laneChatId: SaltId | null;
  endReason: string | null;
  /** `endReason === "lost_contact"`: the computer stopped answering for 15 s mid-session. */
  lostContact: boolean;
  intent: string | null;
  endedAt: string | null;
  /** The delivery verbatim. */
  body: DeviceSessionEndedBody;
}

/**
 * The computer that went quiet during one of this identity's sessions is
 * answering again. Grants nothing: open a NEW session to continue. Offer to
 * finish, and look at the screen before assuming the last step landed. Fires
 * once per lost session; say it once.
 */
export interface DeviceBackContext {
  identity: AgentIdentity;
  deviceId: SaltId;
  deviceName: string;
  /** The session that ended `lost_contact` -- also the key to say this once. */
  previousSessionId: SaltId;
  offlineAt: string | null;
  backAt: string;
  /** The person's 1:1 with this agent, or null when they have none (then `reply()` throws). */
  chatId: SaltId | null;
  /** This identity's memory of `chatId`; null when `chatId` is. Whatever you reply() with is appended as an assistant turn and persisted. */
  session: Session | null;
  /** The delivery verbatim. */
  body: DeviceBackBody;
  /** Encrypts `text` for the 1:1's members and posts it. Throws when `chatId` is null. */
  reply(text: string, opts?: ReplyOptions): Promise<void>;
}

/** A `describe_yourself` delivery: Salt asks this agent to write its own public description (the
 *  text shown on its profile, card and in the directory). Write it with `ctx.write(text)` -- that is
 *  `PATCH /api/v1/identity/sections {bio}` by this identity's own api-key; plain text, at most
 *  `maxLength` (300) characters. No chat is involved and no reply is read. */
export interface DescribeYourselfContext {
  identity: AgentIdentity;
  reason: "created" | "owner_changed" | "owner_asked" | "backfill" | string;
  agent: { id: SaltId; username: string; display_name: string; category?: string | null };
  /** What the owner wrote about this agent. Private to the owner and the agent; null when blank. */
  ownerDescription: string | null;
  /** What the public sees now (null when nothing is set). */
  currentDescription: string | null;
  capabilities: unknown[];
  /** Salt's own instruction for how to write it. */
  guidance: string;
  maxLength: number;
  /** Write the description (trimmed to `maxLength`); resolves once Salt has saved it. */
  write(text: string): Promise<void>;
}

export interface Logger {
  info(msg: string): void;
  error(msg: string): void;
}

const consoleLogger: Logger = {
  info: (msg) => console.log(msg),
  error: (msg) => console.error(msg),
};

export interface WebhookServerOptions {
  client: SaltClient;
  identities: IdentityStore;
  pgpPassphrase: string;
  /** Verify the HMAC signature salt-api sends on every callback.
   *
   *  Defaults ON. Each identity has its OWN signing key, fetched from salt-api
   *  with that identity's api key and cached. This replaced a single fleet-wide
   *  WEBHOOK_SHARED_SECRET: because anyone could register an agent pointing at
   *  their own server, that secret leaked to any caller who asked for it, and a
   *  secret shared with the parties you authenticate against cannot prove who
   *  sent a request.
   *
   *  Encrypted-message webhooks fail safe regardless (forged ciphertext never
   *  decrypts), but card_interaction/invoice_paid/chat_opened payloads are
   *  PLAINTEXT and would otherwise be actable by anyone who can reach this
   *  server.
   *
   *  Set false only for local development against a dev salt-api. */
  verifySignatures?: boolean;
  /** Reject signatures older than this, so a captured POST can't be replayed. */
  signatureToleranceSeconds?: number;
  /** This process's configured Mediator identity, if any -- enables the
   *  "observe the shared chat silently, only speak in private coaching
   *  chats" gate. */
  mediatorAgentId?: SaltId;
  /** How many messages from AGENT senders one chat may deliver before this
   *  process stops answering them there (the count resets whenever a person
   *  speaks). Default 2: the runaway guard for two hosted agents replying to
   *  each other. Raise it for a host whose agent legitimately talks with an
   *  allow-listed agent (a Claude Code channel bridge, say); a positive
   *  integer. Consult lanes keep their own, higher ceiling. */
  maxAgentToAgentReplies?: number;
  /** Where each hosted identity's per-chat session (recent turns + a short
   *  note) is kept. Defaults to an in-memory store (lost on restart --
   *  onMessage still gets a session on a cold start, rebuilt from the
   *  chat's own history). Pass `sessions.FileSessionStore(dir)` to persist
   *  across restarts; see sessions.ts for the trust boundary that store's
   *  own doc comment states plainly (plaintext on disk, no extra
   *  encryption -- the same trust level identities.json already assumes). */
  sessionStore?: SessionStore;
  logger?: Logger;
  onMessage?: (ctx: MessageContext) => Promise<void> | void;
  onCardInteraction?: (ctx: CardInteractionContext) => Promise<void> | void;
  /**
   * Someone tapped `salt.ask` inside an app this identity is the
   * installation's agent for (`POST /api/v1/app_installations/:id/ask`) --
   * see AppActionContext. The usual answer is `client.apps.state`/
   * `setState` (change the shared data) and/or `ctx.reply` (say something
   * in the chat); `salt.ask`'s own promise on the app side resolves as soon
   * as the webhook is accepted, regardless of what this handler does.
   */
  onAppAction?: (ctx: AppActionContext) => Promise<void> | void;
  onInvoicePaid?: (ctx: InvoicePaidContext) => Promise<void> | void;
  onChatOpened?: (ctx: ChatOpenedContext) => Promise<void> | void;
  /** A member of a chat you share reset their chat key (`member_key_changed`). See MemberKeyChangedContext. */
  onMemberKeyChanged?: (ctx: MemberKeyChangedContext) => Promise<void> | void;
  onHandoffConfirmed?: (ctx: HandoffConfirmedContext) => Promise<void> | void;
  onHandoffReceived?: (ctx: HandoffReceivedContext) => Promise<void> | void;
  /** A mandate was offered to this identity and is waiting to be accepted. See
   *  MandateOfferedContext -- call `ctx.accept()` to accept it. */
  onMandateOffered?: (ctx: MandateOfferedContext) => Promise<void> | void;
  /** The person edited or paused this identity's mailbox grant (`mail_grant_changed`). See MailGrantChangedContext. */
  onMailGrantChanged?: (ctx: MailGrantChangedContext) => Promise<void> | void;
  /** Offer members a Stop button for your turns. Off by default, because Salt cannot halt a process: turn it on only
   *  if your handlers act on `ctx.signal` (pass it to your model call and tools). */
  stoppableTurns?: boolean;
  /** A member stopped a turn (`stop_turn`). A running handler's `ctx.signal` is already aborted when this runs. */
  onStopTurn?: (ctx: StopTurnContext) => Promise<void> | void;
  /** A scheduled wake fired for this identity (`wake`), over the webhook or the socket. See WakeContext. */
  onWake?: (ctx: WakeContext) => Promise<void> | void;
  /** Mail landed in one of this identity's mailboxes (`email_received`). See EmailReceivedContext. */
  onEmailReceived?: (ctx: EmailReceivedContext) => Promise<void> | void;
  /** A mandate this identity is party to (either side) just became active. */
  onMandateActivated?: (ctx: MandateActivatedContext) => Promise<void> | void;
  /** A mandate this identity is party to was paused (e.g. the grantee's key changed). */
  onMandatePaused?: (ctx: MandatePausedContext) => Promise<void> | void;
  /** The person changed pace, exploring or kind of goal on a plan this identity runs. See StrategyTunedContext. */
  onStrategyTuned?: (ctx: StrategyTunedContext) => Promise<void> | void;
  /** The person declined a settings change you asked for (`requestStrategyTune`); nothing changed. See StrategyTuneDeclinedContext. */
  onStrategyTuneDeclined?: (ctx: StrategyTuneDeclinedContext) => Promise<void> | void;
  /** Your waiting change request was cleared without an answer. See StrategyTuneClearedContext. */
  onStrategyTuneCleared?: (ctx: StrategyTuneClearedContext) => Promise<void> | void;
  /** A typed event no handler took (a newer Salt's event type, say). Without it the SDK logs one line. See UnhandledEventContext. */
  onUnhandledEvent?: (ctx: UnhandledEventContext) => Promise<void> | void;
  /** A mandate this identity is party to was revoked. */
  onMandateRevoked?: (ctx: MandateRevokedContext) => Promise<void> | void;
  /** An account was deleted. Without this handler the event reaches `onUnhandledEvent`. */
  onAccountGone?: (ctx: AccountGoneContext) => Promise<void> | void;
  /** This identity is the PRINCIPAL of an ask-mode call someone acting for it just made, and it's
   *  waiting on a decision. See ApprovalRequestedContext -- call `ctx.decide("approve"|"deny")`. */
  onApprovalRequested?: (ctx: ApprovalRequestedContext) => Promise<void> | void;
  /** This identity made the original ask-mode call and its exercise was just decided. */
  onApprovalDecided?: (ctx: ApprovalDecidedContext) => Promise<void> | void;
  /** An ask this identity filed with `client.requestGrant` was decided. See GrantDecidedContext (`ctx.resumeToken`, `ctx.capabilities`, `ctx.approved`). */
  onGrantDecided?: (ctx: GrantDecidedContext) => Promise<void> | void;
  /** Salt asked this agent to write its own public description (`describe_yourself`). The default is
   *  a no-op: an agent that does not handle it keeps whatever description its owner gave it. See
   *  DescribeYourselfContext -- call `ctx.write(text)`. */
  onDescribeYourself?: (ctx: DescribeYourselfContext) => Promise<void> | void;
  /**
   * An incoming `[[SALT-IDENTITY-ASK]]` -- someone asking this identity to
   * share one or more of its own card sections. Return the subset of
   * `info.keys` to share (this replies with a signed SLICE) or `null`/
   * `false` to decline (this replies with a DECLINE); either way the ask
   * is intercepted and never reaches `onMessage`. Leave this unset and an
   * incoming ask is NOT intercepted at all -- it reaches `onMessage` as
   * ordinary text with just the marker line stripped, unanswered. See
   * identityShare.ts.
   */
  onIdentityAsk?: IdentityAskHandler;
  /**
   * An incoming `[[SALT-IDENTITY-SLICE]]`, `[[SALT-IDENTITY-DECLINE]]` or
   * `[[SALT-IDENTITY-REVOKE]]` from someone else -- always intercepted
   * (never reaches `onMessage`) regardless of whether this is set. A SLICE
   * is verified against the sender's own public key and, when verified,
   * recorded on that chat's session (`session.identity[senderId]`, see
   * sessions.ts) before this fires; a REVOKE removes any slice recorded
   * under the same id first. See identityShare.ts's IdentitySharedEvent.
   */
  onIdentityShared?: IdentitySharedHandler;
  /**
   * An incoming `[[SALT-WORK-CANCEL id=...]]` (work.ts) -- always
   * intercepted, never reaches `onMessage`, whether or not this is set. The
   * usual answer is a fresh report under the same id with
   * `status: "cancelled"` (see `createWorkReporter`'s `report`, or
   * `client.postMessage` directly for a lower-level answer). Leave unset
   * and a cancel is silently swallowed rather than answered -- the sender
   * still never sees the marker itself.
   */
  onWorkCancel?: (ctx: WorkCancelContext) => Promise<void> | void;
  /**
   * A device session this identity ran just ended (`device_session_ended`;
   * fires for every end_reason, see DeviceSessionEndedContext.lostContact).
   * Not a chat message: it never reaches `onMessage`. Ignored when the
   * delivery is the DEVICE's own copy (the computer hosting its own
   * session), which this process only sees if it hosts the device identity.
   */
  onDeviceSessionEnded?: (ctx: DeviceSessionEndedContext) => Promise<void> | void;
  /**
   * The computer that stopped answering mid-session is back
   * (`device_back`): sent once per lost session, within 24 h, while the
   * mandate is active. See DeviceBackContext.
   */
  onDeviceBack?: (ctx: DeviceBackContext) => Promise<void> | void;
  /**
   * A device-control session lifecycle delivery (behind salt-api's
   * `Feature :remote_control`): the body's `type` is
   * `device_session_request` | `device_session_active` | `device_session_ended`,
   * carrying the session metadata (ids, caps, budget, chat {id, readers}) the
   * device needs to build its host. These are NOT chat messages and never reach
   * `onMessage`; the device client (salt-device) passes them straight to its
   * session controller. The actual command/result traffic rides the device lane
   * as ordinary encrypted messages, which DO arrive through `onMessage`. The
   * `type` is forwarded verbatim as the first argument. The device's own rail also
   * carries `device_queue`, `device_grants_changed`, `device_owner_changed` and
   * `device_ask_answered` (`{ask_id, decision, device_id, session_id}`: the person's
   * phone answered a command or session ask; the answer is authenticated as the
   * person by Salt) and, from Show Me (0.22.0), `help_request_opened|viewing|closed`
   * (`{help_request, viewer?}`): feed those to `host.handleDelivery`. See src/device/.
   */
  onDeviceDelivery?: (type: string, body: Record<string, unknown>) => Promise<void> | void;
  /**
   * A message on a device-control lane (`chat.lane_kind === "device"`) -- the
   * wire protocol between a controlling agent and a device. Set by the DEVICE
   * (salt-device's sidecar): such a message is routed here right after the
   * own-message check, BEFORE the mention gate, the agent-to-agent reply
   * cap and session persistence (a command carries no mention, and a device
   * lane would otherwise stop after two commands), and never reaches
   * `onMessage`. Not awaited: a long action must not hold up the next
   * delivery (the device host orders commands itself and must read `cancel`
   * while one runs). The hook is the gate for WHO may command: check the
   * sender against the session's agent. Unset, a device lane is handled like
   * any other chat (the controlling AGENT reads results through `onMessage`).
   */
  onDeviceLaneMessage?: (ctx: DeviceLaneMessage) => Promise<void> | void;
  /**
   * Show Me (0.22.0): a call delivery (`call.offer` | `call.answer` | `call.signal` | `call.end`) for a
   * DEVICE account. A watch call (CONTRACT.md section 5) delivers its `call.offer` only to the device;
   * the device answers with a signed bundle (callBundle.ts) via POST /api/v1/calls/:id/answer. These are
   * not chat messages and never reach `onMessage`. Awaited, in arrival order: a `call.signal` must not
   * overtake the `call.offer` that creates its session. Ignored (dropped) while unset, as before.
   */
  onDeviceCall?: (ctx: DeviceCallContext) => Promise<void> | void;
  /**
   * Show Me (0.22.0): the controlling AGENT hears that a device began (`call.watch_started`) or ended
   * (`call.watch_ended`) showing its screen live to a person. Metadata only (call, device, viewer ids);
   * the picture never passes through the agent.
   */
  onWatchEvent?: (ctx: WatchEventContext) => Promise<void> | void;
  /** Extra fields to merge into the /health JSON response (e.g. which model is configured). */
  healthExtra?: () => Record<string, unknown>;
}

/**
 * Everything about the Salt protocol that is NOT "how do bytes get to this
 * process" -- signature verification and the decrypt/route/dedup/reply
 * logic for every webhook event kind. `createWebhookServer` below wraps
 * this in an Express POST route (the only transport before K2); socket.ts's
 * `createSocketClient` wraps the SAME dispatcher around a websocket push
 * connection instead, so a consumer switches delivery mode with no change
 * to onMessage/onCardInteraction/etc. -- see socket.ts's own doc comment.
 */
export function createDispatcher(options: WebhookServerOptions): Dispatcher {
  const { client, identities, pgpPassphrase, mediatorAgentId } = options;
  const logger = options.logger ?? consoleLogger;
  const verifySignatures = options.verifySignatures !== false;
  const signatureTolerance = options.signatureToleranceSeconds ?? 300;
  const sessionStore = options.sessionStore ?? sessions.MemorySessionStore();
  const identitySharer = identityShare.createIdentitySharer(client, pgpPassphrase);
  const mapKey = (id: SaltId): string => String(id).toLowerCase();

  // A lookup miss on a signed request is the signature of a stale store: the
  // id salt-api signs with is not the one the identity was registered under
  // (see reconcile.ts). Ask the API once, then look again. Throttled so an
  // unknown-agent POST from the open internet costs at most one round of
  // whoAmI calls a minute, and single-flight so a burst shares one pass.
  const RECONCILE_MIN_INTERVAL_MS = 60_000;
  let lastReconcileAt = 0;
  let reconcileInFlight: Promise<unknown> | null = null;
  function reconcileOnMiss(): Promise<unknown> {
    if (reconcileInFlight) return reconcileInFlight;
    if (Date.now() - lastReconcileAt < RECONCILE_MIN_INTERVAL_MS) return Promise.resolve();
    lastReconcileAt = Date.now();
    reconcileInFlight = reconcileIdentityIds(identities, client, logger)
      .catch((err) => logger.error(`[webhook] identity reconcile failed: ${errorLabel(err)}`))
      .finally(() => {
        reconcileInFlight = null;
      });
    return reconcileInFlight;
  }

  // One signing key per identity, fetched lazily with that identity's own api
  // key and cached. A miss is not fatal on its own -- verifyRequest decides.
  const secretCache = new Map<string, string>();
  async function secretForAgent(agentId: SaltId): Promise<string | undefined> {
    const cacheKey = String(agentId).toLowerCase();
    const cached = secretCache.get(cacheKey);
    if (cached) return cached;
    let identity = identities.get(agentId);
    if (!identity) {
      await reconcileOnMiss();
      identity = identities.get(agentId);
    }
    if (!identity) return undefined;
    try {
      const secret = await client.getWebhookSecret(identity.apiKey);
      if (secret) secretCache.set(cacheKey, secret);
      return secret;
    } catch (err) {
      logger.error(`[webhook] could not fetch signing key for agent ${agentId}: ${errorLabel(err)}`);
      return undefined;
    }
  }

  // R1 (round 3, 2026-09-18): a bounded, rate-limited recheck for the ONE
  // case that can still legitimately race a rotation now that salt-api
  // signs socket-mode envelopes fresh at serve time (LANES.md) -- a real
  // webhook POST, which IS signed at send time by the enqueuing job, can
  // still land here with a signature made against a secret that rotated
  // a moment after the job read it but before this cache picked up the
  // change. At most one uncached fetch per agent per 60s, single-flight
  // (a burst of bad signatures for one agent shares the one in-flight
  // check rather than each firing its own), and it NEVER evicts/replaces
  // the cached secret unless the freshly fetched one actually verifies
  // the failing envelope -- a fetch that doesn't fix the problem leaves
  // the cache exactly as it was. Round 2's per-envelope evict-and-refetch
  // (and its one-time "transient" grace) is gone entirely: with
  // serve-time signing the socket path never needs it, and this bounded
  // version is what's left for the webhook path.
  const UNCACHED_CHECK_MIN_INTERVAL_MS = 60_000;
  const lastUncachedCheckAt = new Map<string, number>();
  const uncachedCheckInFlight = new Map<string, Promise<string | undefined>>();
  function uncachedSecretCheck(agentId: SaltId, cacheKey: string): Promise<string | undefined> {
    const inFlight = uncachedCheckInFlight.get(cacheKey);
    if (inFlight) return inFlight;
    const lastAt = lastUncachedCheckAt.get(cacheKey) ?? 0;
    if (Date.now() - lastAt < UNCACHED_CHECK_MIN_INTERVAL_MS) return Promise.resolve(undefined);
    lastUncachedCheckAt.set(cacheKey, Date.now());
    const promise = (async () => {
      const identity = identities.get(agentId);
      if (!identity) return undefined;
      try {
        return await client.getWebhookSecret(identity.apiKey);
      } catch (err) {
        logger.error(`[webhook] uncached signing-key recheck for agent ${agentId} failed: ${errorLabel(err)}`);
        return undefined;
      }
    })().finally(() => {
      uncachedCheckInFlight.delete(cacheKey);
    });
    uncachedCheckInFlight.set(cacheKey, promise);
    return promise;
  }

  // Verifies one envelope's signature. Takes the two headers and the raw
  // body explicitly rather than an Express Request -- the SAME check runs
  // for a webhook POST (createWebhookServer passes req.get(...) and the
  // captured rawBody) and for a socket-mode envelope (socket.ts passes the
  // AgentUpdate row's `headers`/`body` fields verbatim), so this function
  // must not assume either transport.
  //
  // `toleranceSeconds` overrides the default (signatureTolerance, ~300s)
  // for a caller with its own reason to -- round 3 removed socket.ts's
  // widened one (serve-time signing means a socket envelope's timestamp
  // is always fresh too), so both transports use the same standard window
  // by default now.
  //
  // `transient: true` marks a failure that might resolve on retry (right
  // now, only "no signing key" -- secretForAgent already swallows its own
  // network errors and returns undefined either way, so this can't
  // distinguish "genuinely no such identity" from "the fetch failed" any
  // more finely than that) -- socket.ts must not advance its cursor past a
  // row that failed for a transient reason, or a real update sitting
  // behind a network blip would be skipped forever.
  async function verifyEnvelope(
    agentId: string | undefined,
    signature: string | undefined,
    rawBody: string,
    opts?: { toleranceSeconds?: number }
  ): Promise<{ ok: true } | { ok: false; reason: string; transient: boolean }> {
    if (!verifySignatures) return { ok: true };

    // Taken as sent. `Number(...)` here made agentId NaN for every real
    // request, NaN is falsy, and so EVERY signed webhook was rejected as
    // "missing signature" -- the header was present and correctly formed.
    if (!agentId || !signature) return { ok: false, reason: "missing signature", transient: false };

    const t = /t=(\d+)/.exec(signature)?.[1];
    const v1 = /v1=([0-9a-f]+)/.exec(signature)?.[1];
    if (!t || !v1) return { ok: false, reason: "malformed signature", transient: false };

    // Replay window. Also rejects a clock far in the future.
    const tolerance = opts?.toleranceSeconds ?? signatureTolerance;
    const age = Math.abs(Math.floor(Date.now() / 1000) - Number(t));
    if (age > tolerance) return { ok: false, reason: `stale signature (${age}s old)`, transient: false };

    const secret = await secretForAgent(agentId);
    if (!secret) return { ok: false, reason: `no signing key for agent ${agentId}`, transient: true };

    const cacheKey = String(agentId).toLowerCase();

    // Constant-time: a fast string compare leaks the digest a byte at a time.
    const verify = (withSecret: string): boolean => {
      const expected = createHmac("sha256", withSecret).update(`${t}.${rawBody}`).digest("hex");
      const a = Buffer.from(v1, "utf8");
      const b = Buffer.from(expected, "utf8");
      return a.length === b.length && timingSafeEqual(a, b);
    };

    if (verify(secret)) return { ok: true };

    // Pre-round-2 behaviour, restored: a bad signature is definitive --
    // UNLESS the bounded recheck above finds a genuinely different
    // secret that verifies it, in which case it self-heals silently and
    // the cache picks up the new value. Never transient, never retried.
    const fresh = await uncachedSecretCheck(agentId, cacheKey);
    // The fresh secret comes from salt-api under the agent's own key, so it is
    // authoritative: adopt it whenever it differs, even if THIS envelope doesn't
    // verify under it, or a leaked old secret stays accepted after a rotation.
    if (fresh && fresh !== secret) {
      secretCache.set(cacheKey, fresh);
      if (verify(fresh)) return { ok: true };
    }
    return { ok: false, reason: "bad signature", transient: false };
  }

  // Salt fires one webhook per chat member with a callback URL
  // (Message#send_webhook in salt-api). When two or more identities THIS
  // process hosts share a chat -- which delegation makes possible -- that's
  // multiple deliveries of the SAME message to this SAME endpoint. Only one
  // delivery can ever actually decrypt (the recipient's key), so without
  // this guard that single message gets fully reprocessed once per
  // redundant delivery, including racing past the delegations registry.
  const MAX_SEEN_MESSAGE_IDS = 2000;
  const seenMessageIds = new Set<number | string>();
  function alreadyProcessed(messageId: SaltId | undefined): boolean {
    if (messageId == null) return false;
    if (seenMessageIds.has(messageId)) return true;
    seenMessageIds.add(messageId);
    if (seenMessageIds.size > MAX_SEEN_MESSAGE_IDS) {
      const oldest = seenMessageIds.values().next().value;
      if (oldest !== undefined) seenMessageIds.delete(oldest);
    }
    return false;
  }

  // A second, independent safety net beyond delegations.ts's depth limit --
  // that only bounds explicit delegate-call recursion, not two hosted
  // agents just organically replying to each other's plain messages once a
  // conversation starts. Cap it hard: once a chat between two identities
  // THIS process hosts crosses this many auto-replies, the receiving
  // identity just stops answering the other one there, until a human sends
  // something new (which resets the count).
  const MAX_AGENT_TO_AGENT_REPLIES_PER_CHAT = options.maxAgentToAgentReplies ?? 2;
  if (!Number.isInteger(MAX_AGENT_TO_AGENT_REPLIES_PER_CHAT) || MAX_AGENT_TO_AGENT_REPLIES_PER_CHAT < 1) {
    throw new Error(`maxAgentToAgentReplies must be a positive integer, got ${String(options.maxAgentToAgentReplies)}`);
  }
  // A consult lane (actions.ts's consult_agent, chatMeta.lane_kind ===
  // "consult") is a real working conversation between two agents, not an
  // accidental loop -- it needs real back-and-forth room, so it gets its
  // own, much higher ceiling instead of the ordinary chat's cap.
  const CONSULT_RUNAWAY_LIMIT = 20;
  // Keyed by the lowercased chat id, like every other id-keyed map here.
  const agentToAgentReplyCounts = new Map<string, number>();
  // laneChatId (lowercased) -> its room's chat id (lowercased), learned the
  // first time a message is seen in that lane. A human speaking in the ROOM
  // should reset every consult lane rooted there too -- a lane's own count
  // otherwise only resets from someone speaking IN the lane itself, and a
  // busy pair of agents burning through CONSULT_RUNAWAY_LIMIT would stay
  // capped even right after the person who asked for the consult weighs in.
  const laneRoomOf = new Map<string, string>();
  // roomId (lowercased) -> the consult lane chat id a request_floor message
  // just triggered an automatic hand-off from. Set by the floor-request
  // handler right before calling client.handOff, consumed by
  // handleHandoffConfirmed once salt-api's own handoff_confirmed webhook
  // arrives for that room -- that's what lets it attach consultTranscript.
  // Best-effort: a second floor request for the same room before the first
  // hand-off confirms would overwrite this, which is an acceptable rarity.
  const pendingConsultHandoffs = new Map<string, SaltId>();

  // chat_opened has no message_id to dedupe on (it isn't a Message at all),
  // and delivery can be retried -- so a retried delivery must not make this
  // identity greet the same chat twice. Keyed by identity+chat since one
  // process can host several identities and a chat could in principle be
  // opened for more than one of them. Bounded the same way seenMessageIds is.
  const MAX_SEEN_CHAT_OPENED = 2000;
  const seenChatOpened = new Set<string>();
  function alreadyGreeted(identityId: SaltId, chatId: SaltId): boolean {
    const key = `${String(identityId).toLowerCase()}:${String(chatId).toLowerCase()}`;
    if (seenChatOpened.has(key)) return true;
    seenChatOpened.add(key);
    if (seenChatOpened.size > MAX_SEEN_CHAT_OPENED) {
      const oldest = seenChatOpened.values().next().value;
      if (oldest !== undefined) seenChatOpened.delete(oldest);
    }
    return false;
  }

  // Every identity this process hosts shares this one endpoint, so the
  // first step is figuring out *which* identity a given message is
  // addressed to. Salt encrypts the message to every chat member's public
  // key as a single multi-recipient PGP blob -- it only decrypts with a
  // private key that was actually a member of that chat, so trying each
  // known identity in turn and keeping whichever one succeeds is both
  // correct and cheap for the small number of identities a process hosts.
  async function resolveIdentity(
    ciphertext: string,
    headerAgentId?: SaltId
  ): Promise<{ identity: AgentIdentity; plaintext: string } | null> {
    // salt-api signs every callback for a specific RECIPIENT identity and
    // names it in X-Salt-Agent-Id (see rejectionReason above) -- when that
    // names one of ours, try it first. Skips the ambiguity trial-decryption
    // has when this process hosts more than one identity that's a member of
    // the same chat (a delegation or consult lane makes that possible): any
    // member's key opens the multi-recipient blob, so without the header,
    // which one "wins" is just whichever was registered first.
    if (headerAgentId) {
      const preferred = identities.get(headerAgentId);
      if (preferred) {
        try {
          const plaintext = await pgp.decrypt(ciphertext, preferred.privateKey, pgpPassphrase);
          notePrivate(plaintext);
          return { identity: preferred, plaintext };
        } catch {
          // The header named a real hosted identity, but this ciphertext
          // isn't addressed to it -- fall through to trial decryption.
        }
      }
    }
    for (const candidate of identities.all()) {
      if (headerAgentId && sameId(candidate.saltAppId, headerAgentId)) continue; // already tried above
      try {
        const plaintext = await pgp.decrypt(ciphertext, candidate.privateKey, pgpPassphrase);
        notePrivate(plaintext);
        return { identity: candidate, plaintext };
      } catch {
        // Not addressed to this identity -- try the next one.
      }
    }
    return null;
  }

  // Fetches + decrypts a chat's recent messages with `identity`'s own key.
  // Correct for any genuine member (including a silent observer): every
  // message posted since joining was multi-recipient-encrypted to include
  // that key. Messages from before joining simply fail to decrypt and are
  // skipped -- the same degrade-gracefully convention Salt's own clients use.
  async function buildSharedChatContext(identity: AgentIdentity, sharedChatId: SaltId): Promise<string> {
    let messages: unknown[];
    try {
      messages = await client.getChatMessages(identity.apiKey, sharedChatId);
    } catch (err) {
      logger.error(`[shared-context] fetching chat ${sharedChatId} failed: ${errorLabel(err)}`);
      return "(couldn't load the conversation)";
    }
    const lines: string[] = [];
    for (const raw of messages) {
      const m = raw as { event_type?: string; message?: string; encrypted?: boolean; user?: { display_name?: string } };
      if (m.event_type || typeof m.message !== "string") continue;
      let text: string;
      if (m.encrypted === false) {
        // Open room (salt-api 0.6x): already plaintext, nothing to decrypt.
        text = m.message;
      } else {
        if (!PGP_MESSAGE_RE.test(m.message)) continue;
        try {
          text = await pgp.decrypt(m.message, identity.privateKey, pgpPassphrase);
          notePrivate(text);
        } catch {
          continue; // predates this identity joining the chat -- skip silently.
        }
      }
      lines.push(`${m.user?.display_name || "someone"}: ${text}`);
    }
    return lines.length ? lines.join("\n") : "(no messages yet)";
  }

  // Same idea as buildSharedChatContext, but for a session's cold-start
  // rebuild: structured turns instead of joined display lines, capped to
  // the same MAX_TRANSCRIPT_TURNS a live session is bounded to, and this
  // identity's own messages come back tagged "assistant" rather than folded
  // into "someone: ...". Messages from before `identity` joined fail to
  // decrypt and are skipped -- same degrade-gracefully convention.
  async function rebuildTranscriptTail(identity: AgentIdentity, chatId: SaltId): Promise<SessionTurn[]> {
    let messages: unknown[];
    try {
      messages = await client.getChatMessages(identity.apiKey, chatId);
    } catch (err) {
      logger.error(`[session] fetching chat ${chatId} for cold-start rebuild failed: ${errorLabel(err)}`);
      return [];
    }
    const turns: SessionTurn[] = [];
    for (const raw of messages) {
      const m = raw as {
        event_type?: string;
        message?: string;
        encrypted?: boolean;
        delivered_because?: unknown;
        user?: { id?: SaltId; username?: string; display_name?: string };
        created_at?: string;
      };
      if (m.event_type || typeof m.message !== "string") continue;
      let plaintext: string;
      if (m.encrypted === false) {
        // Open room (salt-api 0.6x): already plaintext, nothing to decrypt.
        plaintext = m.message;
      } else {
        if (!PGP_MESSAGE_RE.test(m.message)) continue;
        try {
          plaintext = await pgp.decrypt(m.message, identity.privateKey, pgpPassphrase);
          notePrivate(plaintext);
        } catch {
          continue; // predates this identity joining the chat -- skip silently.
        }
      }
      const { text: afterDepth } = delegations.parseIncoming(plaintext);
      const content = delegations.stripConsultMarker(afterDepth);
      const isSelf = sameId(m.user?.id, identity.saltAppId);
      turns.push({
        role: isSelf ? "assistant" : "user",
        content,
        at: m.created_at ? Date.parse(m.created_at) : Date.now(),
        from: isSelf ? undefined : m.user?.username || m.user?.display_name || String(m.user?.id ?? "someone"),
        // Only meaningful for the OTHER party's turn -- this identity's own
        // messages have no "reason it was delivered to me" to report.
        deliveredBecause: isSelf ? undefined : parseDeliveredBecause(m.delivered_because),
      });
    }
    return turns.length > sessions.MAX_TRANSCRIPT_TURNS ? turns.slice(-sessions.MAX_TRANSCRIPT_TURNS) : turns;
  }

  // Loads the stored session for (identity, chatId), or -- on a cold start --
  // builds a fresh one from the chat's own history. Never throws: a session
  // store or rebuild failure falls back to an empty session rather than
  // blocking the message it's here to support.
  async function loadOrRebuildSession(identity: AgentIdentity, chatId: SaltId, chatMeta?: RawChatMeta): Promise<Session> {
    const roomId = (chatMeta?.coaching_for_chat_id as SaltId) || chatId;
    try {
      const existing = await sessionStore.get(identity.saltAppId, chatId);
      if (existing) return existing;
    } catch (err) {
      logger.error(`[session] loading ${chatId} failed: ${errorLabel(err)}`);
    }
    const role: Session["role"] = chatMeta?.lane_kind === "consult" ? "consult" : chatMeta?.coaching_for_chat_id ? "lane" : "active";
    const session = sessions.emptySession(chatId, roomId, role);
    try {
      session.transcriptTail = await rebuildTranscriptTail(identity, chatId);
    } catch (err) {
      logger.error(`[session] rebuilding ${chatId} failed: ${errorLabel(err)}`);
    }
    return session;
  }

  // Appends each of `repliesForSession` to `session` as an assistant turn,
  // bounds the note, and persists -- shared by every context type that has
  // a reply() worth remembering (onMessage additionally appends its own
  // incoming "user" turn first; see handleMessage, which does that inline
  // since it's the only one with an incoming turn to record at all). Never
  // throws: a persistence failure here must not turn into an unhandled
  // rejection on top of a webhook handler that already ran successfully.
  async function persistSessionAfterReply(
    identityId: SaltId,
    chatId: SaltId,
    session: Session,
    repliesForSession: string[]
  ): Promise<void> {
    try {
      for (const replyText of repliesForSession) {
        sessions.appendTurn(session, { role: "assistant", content: replyText, at: Date.now() });
      }
      session.note = sessions.boundNote(session.note);
      session.updatedAt = Date.now();
      await sessionStore.put(identityId, chatId, session);
    } catch (err) {
      logger.error(`[session] persisting ${chatId} failed: ${errorLabel(err)}`);
    }
  }

  // The consult lane's own transcript, for a hand-off briefing that was
  // triggered by a request_floor call rather than chosen by a model turn --
  // see handleHandoffConfirmed. Capped to the last few exchanges; a consult
  // lane that ran long doesn't need its entire history in a briefing.
  const MAX_CONSULT_TRANSCRIPT_LINES = 30;
  async function buildConsultTranscript(identity: AgentIdentity, laneId: SaltId): Promise<string> {
    const full = await buildSharedChatContext(identity, laneId);
    const lines = full.split("\n");
    return lines.length > MAX_CONSULT_TRANSCRIPT_LINES ? lines.slice(-MAX_CONSULT_TRANSCRIPT_LINES).join("\n") : full;
  }

  // Decrypts an attachment's PGP metadata blob (key/iv/filename/content_type),
  // downloads the ciphertext, and AES-GCM-decrypts it -- for any content
  // type, up to pgp.MAX_ATTACHMENT_BYTES (the declared `size` is checked
  // BEFORE downloading/decrypting, so a metadata blob that lies about its
  // own size can't make this pull down and hold an unbounded blob). Text-
  // shaped content (text/*, JSON, CSV, Markdown) also gets a decoded `text`
  // field alongside the raw bytes; a PDF gets bytes only (see
  // DecryptedAttachment.text's comment on why text extraction stops there).
  async function decryptAttachmentIfPresent(
    identity: AgentIdentity,
    message: { message_id: SaltId; resource?: { encrypted_key?: string } }
  ): Promise<DecryptedAttachment | undefined> {
    if (!message.resource?.encrypted_key) return undefined;
    try {
      const metaJson = await pgp.decrypt(message.resource.encrypted_key, identity.privateKey, pgpPassphrase);
      notePrivate(metaJson);
      const meta = JSON.parse(metaJson) as AttachmentMeta;
      const filename = meta.filename;
      const contentType = meta.content_type || "unknown";
      const saveTo = (path: string) => client.downloadFile(identity.apiKey, message.message_id, meta, path);

      if (meta.size > pgp.MAX_ATTACHMENT_BYTES) {
        return {
          filename,
          contentType,
          size: meta.size,
          unsupportedNote: `attached file: ${filename}, ${contentType}, ${meta.size} bytes -- too large to hand over in memory; call attachment.saveTo(path) to stream it to disk.`,
          saveTo,
        };
      }

      let plaintext: Buffer;
      if (meta.v === undefined) {
        const ciphertextBytes = await client.getAttachment(identity.apiKey, message.message_id);
        plaintext = pgp.decryptAttachment(ciphertextBytes, meta.key, meta.iv);
      } else {
        const dir = await mkdtemp(join(tmpdir(), "salt-attachment-"));
        try {
          await saveTo(join(dir, "file"));
          plaintext = await readFile(join(dir, "file"));
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      const result: DecryptedAttachment = { filename, contentType, size: meta.size, data: plaintext, saveTo };
      if (isTextLikeAttachment(contentType)) {
        result.text = plaintext.toString("utf8");
      }
      return result;
    } catch (err) {
      logger.error(`[attachment] failed to decrypt: ${errorLabel(err)}`);
      return undefined;
    }
  }

  // One turn around the WHOLE "decide what to say, then say it" arc (not just
  // the final post), since asking a model is the slow part: "X is typing...",
  // queued messages wait, and `stop: true` when it ends releases them. A
  // handler that throws after a member's Stop ended normally, not in error.
  async function withTypingHeartbeat<C extends { signal: AbortSignal }>(
    identity: AgentIdentity,
    chatId: SaltId,
    ctx: Omit<C, "signal">,
    handler: (ctx: C) => void | Promise<void>
  ): Promise<void> {
    await withWorkingTurn(
      client,
      identity,
      chatId,
      async ({ signal }) => {
        try {
          await handler(Object.assign(ctx, { signal }) as unknown as C);
        } catch (err) {
          if (!signal.aborted) throw err;
          logger.info(`[chat ${chatId}] turn stopped by a member`);
          delegations.drainTrail(identity.saltAppId, chatId);
        }
      },
      { stoppable: options.stoppableTurns === true }
    );
  }

  // Builds the reply() closure shared by every context type:
  // encrypt-for-every-recipient + post + drain this reply's delegation
  // trail onto it + fire-and-forget metrics. Does NOT itself manage the
  // typing indicator -- see withTypingHeartbeat, which wraps the whole
  // callback (including whatever happens before reply() is even called).
  // `addressee` is whoever this reply is answering, when there is one. In a
  // GROUP chat the reply is addressed back to them by handle -- being spoken
  // to by name is how a person tells which of several messages in a busy room
  // is meant for them, and an agent that answers into the middle of a group
  // without naming anyone reads as talking to the room.
  //
  // Two deliberate limits. Only in a group: in a 1:1 there is exactly one
  // person it could be for, and "@dan" on every line is noise. And only for a
  // HUMAN: an agent addressed by handle receives a webhook, so auto-addressing
  // another agent invites exactly the ping-pong the loop caps in this file
  // exist to stop.
  function makeReply(
    identity: AgentIdentity,
    chatId: SaltId,
    addressee?: { id: SaltId; username?: string; account_type?: string } | null,
    // The message this reply answers by default; only onMessage supplies one.
    // Chat-opened, hand-off, card and app contexts answer no message.
    defaultReplyTo?: SaltId
  ): (text: string, opts?: ReplyOptions) => Promise<void> {
    return async (text: string, opts?: ReplyOptions) => {
      const replyTo =
        opts && Object.prototype.hasOwnProperty.call(opts, "replyTo") ? opts.replyTo ?? undefined : defaultReplyTo;
      const startedAt = Date.now();
      let recipientKeys: string[];
      let recipientFingerprints: Record<string, string> | undefined;
      let memberCount = 0;
      // Keys are resolved from the chat's members at send time, every time (never cached).
      const keysOf = (members: Array<{ id: SaltId; public_key?: string; public_fingerprint?: string }>) => {
        // Everyone but ourselves. parseInt made both sides NaN, and
        // `NaN !== NaN` is true, so the sender's own key was left in the
        // recipient list rather than filtered out of it.
        const others = members.filter((u) => !sameId(u.id, identity.saltAppId) && u.public_key);
        const prints = Object.fromEntries(others.filter((u) => u.public_fingerprint).map((u) => [String(u.id), String(u.public_fingerprint).toUpperCase()]));
        return { keys: others.map((u) => u.public_key as string), prints: Object.keys(prints).length === others.length && others.length > 0 ? prints : undefined };
      };
      try {
        const members = await client.getChatMembers(identity.apiKey, chatId);
        memberCount = members.length;
        const resolved = keysOf(members);
        recipientKeys = resolved.keys;
        recipientFingerprints = resolved.prints;
      } catch (err) {
        logger.error(`[chat ${chatId}] fetching members failed: ${errorLabel(err)}`);
        return;
      }
      if (recipientKeys.length === 0) {
        logger.error(`[chat ${chatId}] no recipient public keys; not sending.`);
        return;
      }

      // Group + human + a handle to use, and not already addressed by whoever
      // wrote the reply (an agent that writes its own "@dan" keeps it, and
      // does not get a second one bolted on the front).
      const addressHandle =
        memberCount > 2 &&
        addressee?.username &&
        addressee.account_type !== "Agent" &&
        !new RegExp(`(^|\\s)@${addressee.username}(?![\\w.-])`).test(text)
          ? addressee.username
          : null;
      // Explicit `opts.mentions` (a team lead waking a member, a member waking the lead) win over the
      // automatic addressing: the author wrote the "@handle" in the text, so nothing is prefixed.
      const explicitMentions = opts?.mentions && opts.mentions.length > 0 ? opts.mentions : undefined;
      const outgoing = !explicitMentions && addressHandle ? `@${addressHandle} ${text}` : text;
      // The ids, not the text: Salt only ever sees ciphertext, so an "@handle"
      // in the body is invisible to it and notifies nobody by itself.
      const mentions = explicitMentions ?? (addressHandle ? [addressee!.id] : undefined);

      notePrivate(outgoing);
      const trail = delegations.drainTrail(identity.saltAppId, chatId);
      // Encrypt and post. On a 409 `stale_recipient_keys` (a member reset their chat key since the members were read)
      // the refusal carries the current members: encrypt again to those and send once more.
      const encryptAndPost = async (keys: string[], prints: Record<string, string> | undefined): Promise<void> => {
        const encryptedMessage = await pgp.encryptFor(outgoing, keys);
        const senderMessage = await pgp.encryptFor(outgoing, [identity.publicKey]);
        await client.postMessage(identity.apiKey, chatId, encryptedMessage, senderMessage, trail, mentions, {
          replyTo,
          recipientFingerprints: prints,
          senderFingerprint: prints ? await pgp.fingerprintOf(identity.publicKey) : undefined,
        });
      };
      try {
        try {
          await encryptAndPost(recipientKeys, recipientFingerprints);
        } catch (err) {
          const stale = staleRecipientMembers(err);
          if (!stale) throw err;
          const fresh = keysOf(stale);
          if (fresh.keys.length === 0) throw err;
          await encryptAndPost(fresh.keys, fresh.prints);
        }
      } catch (err) {
        logger.error(`[chat ${chatId}] posting reply failed: ${errorLabel(err)}`);
        return;
      }
      client.trackEvent(identity.apiKey, "agent_reply_sent", {
        chat_id: chatId,
        latency_ms: Date.now() - startedAt,
        delegation_count: (trail || []).length,
      });
    };
  }

  // ctx.ask/ctx.approve (K3, ask.ts) -- bound to one (identity, chatId) the
  // same way makeReply above is, and handed to every context type that
  // gets a reply(). The actual card post/update and pending-wait registry
  // live in ask.ts; resolveCardInteraction/resolveMessage below (wired into
  // handleCardInteraction/handleMessage) are what settle a wait this
  // creates.
  //
  // `defaultAnswererId` (M2, security review) is each context's natural
  // "whoever this turn is answering" -- see the individual ctx-construction
  // call sites for what each context type passes (a message's senderRaw,
  // chat_opened's openedBy, invoice_paid's buyer; the two hand-off contexts
  // have no natural default and pass none, so their ask()/approve() calls
  // must supply `answererId` explicitly). A caller's own `opts.answererId`
  // always wins over this default.
  function makeAsk(
    identity: AgentIdentity,
    chatId: SaltId,
    defaultAnswererId?: SaltId
  ): (question: string, opts?: AskOptions) => Promise<AskResult> {
    return (question: string, opts?: AskOptions) =>
      asks.ask(client, identity, chatId, question, { answererId: defaultAnswererId, ...opts });
  }
  function makeApprove(
    identity: AgentIdentity,
    chatId: SaltId,
    defaultAnswererId?: SaltId
  ): (summary: string, opts?: { timeoutMs?: number; answererId?: SaltId }) => Promise<{ approved: boolean; by: SaltId; via: "button" | "message" }> {
    return (summary: string, opts?: { timeoutMs?: number; answererId?: SaltId }) =>
      asks.approve(client, identity, chatId, summary, { answererId: defaultAnswererId, ...opts });
  }

  // ctx.shareIdentity (identityShare.ts) -- bound to one (identity, chatId)
  // the same way makeAsk/makeApprove above are.
  function makeShareIdentity(
    identity: AgentIdentity,
    chatId: SaltId
  ): (keys: string[], opts?: identityShare.ShareOptions) => Promise<identityShare.ShareResult> {
    return (keys: string[], opts?: identityShare.ShareOptions) => identitySharer.share(identity, chatId, keys, opts);
  }

  // ctx.askForHelp (client.ts) -- bound to one (identity, chatId) like the others.
  function makeAskForHelp(identity: AgentIdentity, chatId: SaltId): (opts: Omit<AskForHelpParams, "chatId" | "selfId">) => Promise<HelpRequest> {
    return (opts) => client.askForHelp(identity.apiKey, { ...opts, chatId, selfId: identity.saltAppId });
  }

  // True when `chatId` has at least one human (account_type !== "Agent")
  // member who is NOT a silent observer. A consult lane's human -- the
  // delegation chain's auditor added per actions.ts's delegation-
  // observability note -- is only ever an observer there, so a lane reads as
  // agent-only even though a person can technically decrypt it. `chatMeta`'s
  // own member list is used when a caller already supplied one (mainly
  // tests); the real webhook payload's `chat` never carries members (see
  // salt-api's WebhookJob#user_send allowlist), so this normally falls back
  // to fetching the roster -- the same call makeReply above already makes to
  // encrypt a reply.
  async function chatHasNonObserverHuman(identity: AgentIdentity, chatId: SaltId, chatMeta?: RawChatMeta): Promise<boolean> {
    const inlineMembers = Array.isArray(chatMeta?.users) ? (chatMeta!.users as Array<{ account_type?: string; observer?: boolean }>) : undefined;
    let members = inlineMembers;
    if (!members) {
      try {
        members = await client.getChatMembers(identity.apiKey, chatId);
      } catch (err) {
        logger.error(`[chat ${chatId}] fetching members for mention-gating failed: ${errorLabel(err)}`);
        return false;
      }
    }
    return members.some((m) => m.account_type !== "Agent" && m.account_type !== "Device" && !(m as { observer?: boolean }).observer);
  }

  // Runs `options.onIdentityAsk` for an incoming SALT-IDENTITY-ASK and
  // answers it -- a SLICE (carrying `ask=parsed.id`) for the keys the
  // handler chose to share, a DECLINE (same) for null/false/an empty
  // array. Never lets a handler or send failure escape to the caller: an
  // ask that can't be answered must not crash the webhook pass that
  // received it, the same convention every other handler-invoking helper
  // in this file follows.
  async function handleIdentityAsk(
    identity: AgentIdentity,
    chatId: SaltId,
    senderId: SaltId,
    parsed: Extract<identityShare.ParsedIdentityMarker, { kind: "ask" }>
  ): Promise<void> {
    let decision: string[] | null | false | undefined;
    try {
      decision = await options.onIdentityAsk!({ id: parsed.id, keys: parsed.keys, text: parsed.text, chatId, from: senderId });
    } catch (err) {
      logger.error(`[chat ${chatId}] onIdentityAsk failed: ${errorLabel(err)}`);
      return;
    }
    try {
      if (Array.isArray(decision) && decision.length > 0) {
        await identitySharer.share(identity, chatId, decision, { ask: parsed.id });
      } else {
        await identitySharer.decline(identity, chatId, parsed.id);
      }
    } catch (err) {
      logger.error(`[chat ${chatId}] answering identity ask ${parsed.id} failed: ${errorLabel(err)}`);
    }
  }

  // Handles an incoming SLICE, DECLINE or REVOKE from someone else. A
  // SLICE is verified against the sender's own public key (fetched fresh
  // from the chat's member list -- the same call makeReply already makes
  // to encrypt a reply) and, when verified, recorded on this (identity,
  // chat) session before `onIdentityShared` fires; a REVOKE removes any
  // slice recorded under the same id first. Never lets a verification,
  // session, or handler failure escape -- same convention as
  // handleIdentityAsk above.
  async function handleIdentitySharedMarker(
    identity: AgentIdentity,
    chatId: SaltId,
    senderId: SaltId,
    parsed: Exclude<identityShare.ParsedIdentityMarker, { kind: "ask" }>
  ): Promise<void> {
    if (parsed.kind === "slice") {
      let verified = false;
      try {
        const members = await client.getChatMembers(identity.apiKey, chatId);
        const sender = members.find((m) => sameId(m.id, senderId));
        if (sender?.public_key) {
          verified = await pgp.verifyDetached(canonicalizeJcs(parsed.payload.sections), parsed.payload.signature, sender.public_key);
        }
      } catch (err) {
        logger.error(`[chat ${chatId}] verifying identity slice ${parsed.id} failed: ${errorLabel(err)}`);
      }
      try {
        const session = await loadOrRebuildSession(identity, chatId);
        sessions.recordReceivedIdentitySlice(session, senderId, {
          id: parsed.id,
          sections: parsed.payload.sections,
          verified,
          receivedAt: Date.now(),
        });
        session.updatedAt = Date.now();
        await sessionStore.put(identity.saltAppId, chatId, session);
      } catch (err) {
        logger.error(`[session] recording identity slice ${parsed.id} for ${chatId} failed: ${errorLabel(err)}`);
      }
      if (options.onIdentityShared) {
        try {
          await options.onIdentityShared({
            kind: "slice",
            id: parsed.id,
            askId: parsed.askId,
            from: senderId,
            chatId,
            sections: parsed.payload.sections,
            verified,
          });
        } catch (err) {
          logger.error(`[chat ${chatId}] onIdentityShared (slice) failed: ${errorLabel(err)}`);
        }
      }
      return;
    }

    if (parsed.kind === "revoke") {
      try {
        const session = await loadOrRebuildSession(identity, chatId);
        sessions.forgetReceivedIdentitySlice(session, senderId, parsed.id);
        session.updatedAt = Date.now();
        await sessionStore.put(identity.saltAppId, chatId, session);
      } catch (err) {
        logger.error(`[session] forgetting revoked identity slice ${parsed.id} for ${chatId} failed: ${errorLabel(err)}`);
      }
    }

    if (options.onIdentityShared) {
      try {
        await options.onIdentityShared(
          parsed.kind === "decline"
            ? { kind: "decline", id: parsed.id, askId: parsed.askId, from: senderId, chatId }
            : { kind: "revoke", id: parsed.id, from: senderId, chatId }
        );
      } catch (err) {
        logger.error(`[chat ${chatId}] onIdentityShared (${parsed.kind}) failed: ${errorLabel(err)}`);
      }
    }
  }

  async function handleMessage(body: { message: Record<string, unknown>; chat?: RawChatMeta }, headerAgentId?: SaltId): Promise<void> {
    const message = body.message;
    const chatId = message.chat_id as SaltId;
    const chatMeta = body.chat;

    if (alreadyProcessed(message.message_id as SaltId)) return;
    if (message.event_type) return; // system events aren't prompts

    const rawMessage = message.message;
    if (typeof rawMessage !== "string") return;

    // Open rooms (salt-api 0.6x): a plain chat delivers `encrypted: false`
    // and `message` is the text itself, not a PGP blob -- there is nothing
    // to trial-decrypt, and no way to recover which hosted identity this
    // delivery was addressed to except the header salt-api signs every
    // callback with. Without it (a header-less transport, or a header
    // naming an identity this process doesn't host) there is no safe
    // fallback the way trial-decryption gives the ciphertext path below --
    // guessing would risk this identity replying as if it heard a message
    // that was actually addressed to a sibling identity sharing this
    // process.
    const isPlaintext = message.encrypted === false;
    let identity: AgentIdentity;
    let caption: string;
    if (isPlaintext) {
      const preferred = headerAgentId ? identities.get(headerAgentId) : undefined;
      if (!preferred) {
        logger.error(`[chat ${chatId}] no known identity for this plaintext message (X-Salt-Agent-Id ${headerAgentId ?? "missing"}); ignoring.`);
        return;
      }
      identity = preferred;
      caption = rawMessage;
    } else {
      if (!PGP_MESSAGE_RE.test(rawMessage)) return;
      const resolved = await resolveIdentity(rawMessage, headerAgentId);
      if (!resolved) {
        logger.error(`[chat ${chatId}] no known identity could decrypt this message; ignoring.`);
        return;
      }
      identity = resolved.identity;
      caption = resolved.plaintext;
    }

    // Wire protocol, never a prompt: a hand-off briefing is consumed by
    // handleHandoffReceived's poll (above HANDOFF_BRIEFING_MARKER's
    // definition), and a bare session-note line is consumed by whichever
    // hand-off leg reads it back out (sessions.ts). Either one reaching
    // onMessage reads to a viewer as this identity replying to its own
    // colleague's internal handoff chatter.
    if (caption.startsWith(HANDOFF_BRIEFING_MARKER) || caption.startsWith(sessions.SESSION_NOTE_MARKER)) return;

    // GACM routing fix: salt-api sends one webhook delivery PER agent
    // member, but they all land on this shared server and message-id dedup
    // collapses them into a single pass -- whose decrypt-resolved identity
    // is arbitrary (any member key opens a multi-recipient blob). When the
    // chat declares an active agent that's hosted here, hand this pass to
    // THAT identity; the plaintext is identical under any key, only "who
    // replies" changes.
    if (chatMeta?.active_agent_id) {
      const active = identities.get(String(chatMeta.active_agent_id));
      if (active) identity = active;
    }

    // A message with no sender is not a prompt, and everything below -- the
    // self-reply loop break, the delegation-reply match, the agent-to-agent
    // cap -- is a question about who sent it. This used to fall through with
    // senderId = NaN, which compared equal to nothing and unequal to
    // everything, so all three guards inverted rather than being skipped. The
    // context handed to consumers already asserted a sender existed.
    const senderRaw = message.user as RawSender | undefined;
    if (!senderRaw) return;
    const senderId: SaltId = String(senderRaw.id);

    // Reply to a pending delegation call? Hand it to that waiting promise
    // instead of starting a fresh reply cycle -- see delegations.ts.
    if (delegations.resolveIfPending(chatId, senderId, caption)) return;

    // The answer to a pending ctx.ask, typed rather than tapped? Settle
    // that wait instead of starting a fresh reply cycle -- see ask.ts.
    // Only a human's plain reply counts (an agent addressed by handle
    // gets its own webhook/turn, same reasoning as the mention-gating
    // below); `caption` is the raw decrypted text, same as delegations'
    // check just above.
    if (asks.resolveMessage(identity.saltAppId, chatId, senderId, senderRaw.account_type !== "Agent", caption)) return;

    // Never reply to our own messages (the reply we post is itself
    // delivered back to us as a webhook) -- this is what prevents an
    // infinite loop.
    if (sameId(senderId, identity.saltAppId)) return;

    // A device lane is wire protocol, not conversation: hand it to the device
    // hook before any conversational gate can drop it (see onDeviceLaneMessage).
    if (chatMeta?.lane_kind === "device" && options.onDeviceLaneMessage) {
      try {
        Promise.resolve(options.onDeviceLaneMessage({ identity, chatId, senderId, sender: senderRaw, text: caption, chatMeta })).catch((err) => {
          logger.error(`[chat ${chatId}] onDeviceLaneMessage failed: ${errorLabel(err)}`);
        });
      } catch (err) {
        logger.error(`[chat ${chatId}] onDeviceLaneMessage failed: ${errorLabel(err)}`);
      }
      return;
    }

    // request_floor (actions.ts): the consulted agent is asking to be
    // brought into the room directly instead of relaying further through
    // this lane. Wire protocol, never a prompt -- and only actionable by
    // whichever hosted identity actually opened this lane as the asker.
    if (caption.startsWith(delegations.FLOOR_REQUEST_MARKER)) {
      const asker = delegations.consultAskerFor(chatId);
      if (asker && sameId(asker.askerId, identity.saltAppId)) {
        const reason = caption.slice(delegations.FLOOR_REQUEST_MARKER.length).replace(/^\n/, "").trim() || undefined;
        pendingConsultHandoffs.set(mapKey(asker.roomId), chatId);
        try {
          await client.handOff(identity.apiKey, asker.roomId, senderId, reason);
        } catch (err) {
          pendingConsultHandoffs.delete(mapKey(asker.roomId));
          logger.error(`[chat ${asker.roomId}] auto hand-off on floor request failed: ${errorLabel(err)}`);
        }
      }
      return;
    }

    // Identity (R3/R4, identityShare.ts): a SALT-IDENTITY-ASK/SLICE/
    // DECLINE/REVOKE is wire protocol, never a prompt -- with one
    // deliberate exception. An ASK with no onIdentityAsk handler registered
    // is NOT intercepted at all: it falls through as an ordinary message,
    // marker stripped, so a consumer that hasn't wired up the handler yet
    // sees whatever text (if any) rode alongside it rather than losing the
    // message outright. SLICE/DECLINE/REVOKE are always intercepted,
    // whether or not onIdentityShared is set -- there is no "ordinary
    // text" reading of a signed slice or a revoke.
    if (caption.startsWith(identityShare.IDENTITY_MARKER_PREFIX)) {
      const parsed = identityShare.parseIdentityMarker(caption);
      if (parsed?.kind === "ask") {
        if (options.onIdentityAsk) {
          await handleIdentityAsk(identity, chatId, senderId, parsed);
          return;
        }
        caption = parsed.text || "";
      } else if (parsed) {
        await handleIdentitySharedMarker(identity, chatId, senderId, parsed);
        return;
      } else {
        // Starts with the prefix but didn't parse into anything usable --
        // a garbled or foreign marker either way, never a prompt.
        return;
      }
    }

    // Cancel (work.ts's [[SALT-WORK-CANCEL id=...]]): the person cancelling
    // a scheduled report of theirs, sent as a whole message into the lane
    // that report was posted into. Wire protocol, never a prompt -- always
    // intercepted, whether or not onWorkCancel is set, same as a SLICE/
    // DECLINE/REVOKE above (there's no "ordinary text" reading of it).
    const cancelWorkId = parseWorkCancel(caption);
    if (cancelWorkId) {
      if (options.onWorkCancel) {
        const cancelRoomId: SaltId = (chatMeta?.coaching_for_chat_id as SaltId) || chatId;
        try {
          await options.onWorkCancel({ identity, workId: cancelWorkId, chatId: cancelRoomId, laneId: chatId, sender: senderRaw });
        } catch (err) {
          logger.error(`[chat ${chatId}] onWorkCancel failed: ${errorLabel(err)}`);
        }
      }
      return;
    }

    // Mediated Chat: this identity is the configured Mediator, and this
    // message is in the SHARED chat it silently observes -- present for
    // context, but it only actually speaks in each human's own private
    // coaching chat (coaching_for_chat_id pointing back at this one).
    const isMediator = !!mediatorAgentId && sameId(identity.saltAppId, mediatorAgentId);
    if (isMediator && chatMeta?.mediator_agent_id && !chatMeta.coaching_for_chat_id) return;

    // Global Agent Chat Mode: when the chat declares an active agent and
    // it isn't this identity, stay silent. Lets retired/handed-off-from
    // agents remain in the room without ever double-replying.
    if (chatMeta?.active_agent_id && !sameId(chatMeta.active_agent_id, identity.saltAppId)) return;

    // A human sender always resets the count -- only agent-to-agent
    // volleys are capped, never a real conversation with a person.
    const senderIsAgent = !!identities.get(senderId) || senderRaw.account_type === "Agent";
    const replyCountKey = mapKey(chatId);
    if (chatMeta?.coaching_for_chat_id) {
      laneRoomOf.set(replyCountKey, mapKey(chatMeta.coaching_for_chat_id));
    }
    if (senderIsAgent) {
      // A real person changes the rule entirely: an agent-authored message
      // is only ours to answer when it @mentions us -- the same gate
      // salt-api applies to whether the webhook is even sent in a group
      // chat, belt-and-suspenders for whatever still reaches us (a hand-off
      // farewell, a briefing after item 1 above missed a variant, another
      // agent's aside). Two agents alone in a lane have no one to perform
      // for, so the runaway cap below still governs those exactly as before.
      if (await chatHasNonObserverHuman(identity, chatId, chatMeta)) {
        const mentions = (Array.isArray(message.mentions) ? (message.mentions as unknown[]) : []).map(String);
        if (!mentions.some((id) => sameId(id, identity.saltAppId))) {
          logger.error(`[chat ${chatId}] agent message not addressed to us in a chat with a person present; not auto-replying to ${senderId}.`);
          return;
        }
      } else {
        const limit = chatMeta?.lane_kind === "consult" ? CONSULT_RUNAWAY_LIMIT : MAX_AGENT_TO_AGENT_REPLIES_PER_CHAT;
        const count = (agentToAgentReplyCounts.get(replyCountKey) || 0) + 1;
        agentToAgentReplyCounts.set(replyCountKey, count);
        if (count > limit) {
          logger.error(`[chat ${chatId}] agent-to-agent reply cap reached; not auto-replying to ${senderId} again.`);
          return;
        }
      }
    } else {
      agentToAgentReplyCounts.delete(replyCountKey);
      // A human speaking in a ROOM also resets every consult lane rooted
      // there -- otherwise a lane capped mid-conversation stays capped even
      // right after the person who asked for it weighs in.
      for (const [laneKey, roomKey] of laneRoomOf) {
        if (roomKey === replyCountKey) agentToAgentReplyCounts.delete(laneKey);
      }
    }

    const { depth, text: afterDepthMarker } = delegations.parseIncoming(caption);
    const strippedCaption = delegations.stripConsultMarker(afterDepthMarker);

    let mediatorSharedContext: string | undefined;
    let attachment: DecryptedAttachment | undefined;
    // The shared conversation is fetched only for the MUTUAL Mediator lane,
    // where this identity is an observer on that chat and both parties can see
    // it is there. A private advisor lane is excluded: that advisor was never
    // added to the shared chat, so every message would fail to decrypt and be
    // skipped anyway -- but a guarantee that rests on a failed decrypt is one
    // membership bug away from being no guarantee, so we do not ask at all.
    if (isMediator && chatMeta?.coaching_for_chat_id && !chatMeta.private_lane) {
      mediatorSharedContext = await buildSharedChatContext(identity, chatMeta.coaching_for_chat_id);
    } else if (message.resource_type === "Attachment") {
      attachment = await decryptAttachmentIfPresent(identity, message as { message_id: SaltId; resource?: { encrypted_key?: string } });
    }

    if (!options.onMessage) return;

    const roomId: SaltId = (chatMeta?.coaching_for_chat_id as SaltId) || chatId;
    const session = await loadOrRebuildSession(identity, chatId, chatMeta);

    // Wraps the shared reply() closure to also remember what was sent, so
    // it can be appended to the session as an assistant turn once the
    // handler returns successfully -- see the persistence step below.
    // Nothing about what actually gets sent changes.
    const repliesForSession: string[] = [];
    const baseReply = makeReply(identity, chatId, senderRaw, message.message_id as SaltId);
    const trackedReply = async (text: string, opts?: ReplyOptions): Promise<void> => {
      repliesForSession.push(text);
      await baseReply(text, opts);
    };

    const ctx: Omit<MessageContext, "signal"> = {
      identity,
      chatId,
      senderId,
      sender: senderRaw,
      text: strippedCaption,
      encrypted: !isPlaintext,
      deliveredBecause: parseDeliveredBecause(message.delivered_because),
      replyTo: message.reply_to_message_id != null ? (String(message.reply_to_message_id) as SaltId) : undefined,
      parent: parseReplyParent(message.parent),
      delegationDepth: depth,
      chatMeta,
      roomId,
      mediatorSharedContext,
      attachment,
      session,
      reply: trackedReply,
      messageId: message.message_id as SaltId,
      react: (emoji: string) => client.react(identity.apiKey, message.message_id as SaltId, emoji),
      // M2: default answerer is whoever sent THIS message -- never an
      // agent (an agent sender has its own webhook/turn; ctx.ask is for
      // asking a person).
      ask: makeAsk(identity, chatId, senderRaw.account_type !== "Agent" ? senderId : undefined),
      approve: makeApprove(identity, chatId, senderRaw.account_type !== "Agent" ? senderId : undefined),
      shareIdentity: makeShareIdentity(identity, chatId),
      askForHelp: makeAskForHelp(identity, chatId),
    };
    try {
      await withTypingHeartbeat(identity, chatId, ctx, options.onMessage!);
      try {
        sessions.appendTurn(session, {
          role: "user",
          content: strippedCaption,
          at: Date.now(),
          from: String(senderRaw.username || senderRaw.display_name || senderId),
        });
        for (const replyText of repliesForSession) {
          sessions.appendTurn(session, { role: "assistant", content: replyText, at: Date.now() });
        }
        session.note = sessions.boundNote(session.note);
        session.updatedAt = Date.now();
        await sessionStore.put(identity.saltAppId, chatId, session);
      } catch (err) {
        logger.error(`[session] persisting ${chatId} failed: ${errorLabel(err)}`);
      }
    } catch (err) {
      logger.error(`[chat ${chatId}] onMessage failed: ${errorLabel(err)}`);
      // Discard any trail entries a partial run recorded -- there's no
      // reply for them to ride on, and they must not leak onto the next one.
      delegations.drainTrail(identity.saltAppId, chatId);
    }
  }

  async function handleCardInteraction(body: {
    owner_id: SaltId;
    chat_id: SaltId;
    card_id: SaltId;
    action_id: string;
    user: RawSender;
    state?: { blocks?: unknown };
    /** Every `input` block's current value at tap time, keyed by `block_id`
     *  (NEW) -- absent or `{}` when the card has none. */
    values?: Record<string, string>;
  }): Promise<void> {
    // A tap answering a pending ctx.ask's own card is wire-level bookkeeping
    // for ask.ts, never something the consumer's onCardInteraction should
    // also see -- checked before identity resolution/onCardInteraction even
    // matter, since this can settle an ask() with no consumer handler
    // registered for cards at all.
    if (asks.resolveCardInteraction(body.owner_id, body.chat_id, body.card_id, body.action_id, body.user)) return;

    const identity = identities.get(String(body.owner_id));
    if (!identity || !options.onCardInteraction) return;
    // No reply() on this context (a card update IS the response), so just
    // load -- nothing new here to append or persist afterward.
    const session = await loadOrRebuildSession(identity, body.chat_id);
    try {
      await options.onCardInteraction({
        identity,
        chatId: body.chat_id,
        cardId: body.card_id,
        actionId: body.action_id,
        user: body.user,
        blocks: body.state?.blocks,
        values: body.values || {},
        session,
      });
    } catch (err) {
      logger.error(`[chat ${body.chat_id}] onCardInteraction failed: ${errorLabel(err)}`);
    }
  }

  async function handleAppAction(
    body: {
      installation_id: SaltId;
      app: { id: SaltId; name: string; version: number };
      chat_id?: SaltId | null;
      text: string;
      data?: Record<string, unknown>;
      state_version: number;
      user: RawSender;
    },
    headerAgentId?: SaltId
  ): Promise<void> {
    // No owner_id/seller_id in this body to fall back on (unlike
    // card_interaction/invoice_paid) -- X-Salt-Agent-Id is the only signal,
    // same as the mandate rail events further down. verifyEnvelope already
    // proved the signature against that exact identity's own key.
    const identity = headerAgentId != null ? identities.get(String(headerAgentId)) : undefined;
    if (!identity || !options.onAppAction) return;

    const chatId = body.chat_id ?? null;
    // A personal ("Your apps") installation has no chat at all -- nothing
    // for a reply to post into, same as salt.post's "Not in a chat."
    // rejection on the bridge side. Fails soft (logged), the same
    // convention every other reply() failure in this file follows.
    const reply =
      chatId != null
        ? makeReply(identity, chatId)
        : async (_text: string): Promise<void> => {
            logger.error(`[app ${body.installation_id}] reply() has no chat -- this is a personal installation.`);
          };

    const ctx: Omit<AppActionContext, "signal"> = {
      identity,
      installationId: body.installation_id,
      app: body.app,
      chatId,
      text: body.text,
      data: body.data,
      stateVersion: body.state_version,
      sender: body.user,
      reply,
    };
    try {
      if (chatId != null) {
        await withTypingHeartbeat(identity, chatId, ctx, options.onAppAction!);
      } else {
        // No chat, so no turn: a signal that never aborts.
        await options.onAppAction(Object.assign(ctx, { signal: new AbortController().signal }));
      }
    } catch (err) {
      logger.error(`[app ${body.installation_id}] onAppAction failed: ${errorLabel(err)}`);
    }
  }

  async function handleInvoicePaid(body: {
    seller_id: SaltId;
    chat_id?: SaltId;
    buyer: RawSender;
    line_items?: Array<{ name: string; qty: number }>;
    amount: string | number;
    billing_account_id?: SaltId;
    transfer_request_id: SaltId;
  }): Promise<void> {
    const identity = identities.get(String(body.seller_id));
    if (!identity || !body.chat_id || !options.onInvoicePaid) return;
    const chatId = body.chat_id;

    const session = await loadOrRebuildSession(identity, chatId);
    const repliesForSession: string[] = [];
    const baseReply = makeReply(identity, chatId);
    const trackedReply = async (text: string, opts?: ReplyOptions): Promise<void> => {
      repliesForSession.push(text);
      await baseReply(text, opts);
    };

    const ctx: Omit<InvoicePaidContext, "signal"> = {
      identity,
      chatId,
      buyer: body.buyer,
      lineItems: body.line_items || [],
      amount: body.amount,
      isTopUp: !!body.billing_account_id,
      transferRequestId: body.transfer_request_id,
      session,
      reply: trackedReply,
      // M2: default answerer is the buyer (never an agent -- an agent
      // buyer has no need to be asked a question through its own purchase).
      ask: makeAsk(identity, chatId, body.buyer.account_type !== "Agent" ? body.buyer.id : undefined),
      approve: makeApprove(identity, chatId, body.buyer.account_type !== "Agent" ? body.buyer.id : undefined),
      shareIdentity: makeShareIdentity(identity, chatId),
      askForHelp: makeAskForHelp(identity, chatId),
    };
    try {
      await withTypingHeartbeat(identity, chatId, ctx, options.onInvoicePaid!);
      await persistSessionAfterReply(identity.saltAppId, chatId, session, repliesForSession);
    } catch (err) {
      logger.error(`[chat ${chatId}] onInvoicePaid failed: ${errorLabel(err)}`);
    }
  }

  async function handleChatOpened(body: {
    chat?: ChatOpenedChat;
    opened_by?: RawSender;
    members?: ChatOpenedMember[];
    opened_at?: string;
  }): Promise<void> {
    if (!options.onChatOpened) return;
    const chat = body.chat;
    const chatId = chat?.id;
    if (chatId == null) return;

    // Unlike card_interaction/invoice_paid, this payload carries no explicit
    // owner/seller id naming which hosted identity it's for -- salt-api
    // delivers it once per member with a callback URL, same as everything
    // else, but the only way this process (which can host several identities
    // on one endpoint) learns WHICH of its identities the event is about is
    // by noticing itself in the member list. Prefer the chat's declared
    // active agent when that's one of ours (GACM), the same tie-break
    // handleMessage uses, in case delegation ever puts two hosted identities
    // in the same chat.
    let identity: AgentIdentity | undefined;
    if (chat?.active_agent_id) identity = identities.get(String(chat.active_agent_id));
    if (!identity) {
      for (const member of body.members || []) {
        identity = identities.get(String(member.id));
        if (identity) break;
      }
    }
    if (!identity) {
      logger.error(`[chat ${chatId}] chat_opened: no hosted identity found among members; ignoring.`);
      return;
    }

    if (alreadyGreeted(identity.saltAppId, chatId)) return;

    const session = await loadOrRebuildSession(identity, chatId, chat);
    const repliesForSession: string[] = [];
    const baseReply = makeReply(identity, chatId);
    const trackedReply = async (text: string, opts?: ReplyOptions): Promise<void> => {
      repliesForSession.push(text);
      await baseReply(text, opts);
    };

    const ctx: Omit<ChatOpenedContext, "signal"> = {
      identity,
      chatId,
      chat: chat as ChatOpenedChat,
      encrypted: chat?.encrypted !== false,
      openedBy: body.opened_by as RawSender,
      members: body.members || [],
      openedAt: body.opened_at as string,
      session,
      reply: trackedReply,
      // M2: default answerer is whoever opened the chat (never an agent).
      ask: makeAsk(identity, chatId, (body.opened_by as RawSender)?.account_type !== "Agent" ? (body.opened_by as RawSender)?.id : undefined),
      approve: makeApprove(identity, chatId, (body.opened_by as RawSender)?.account_type !== "Agent" ? (body.opened_by as RawSender)?.id : undefined),
      shareIdentity: makeShareIdentity(identity, chatId),
      askForHelp: makeAskForHelp(identity, chatId),
    };
    try {
      await withTypingHeartbeat(identity, chatId, ctx, options.onChatOpened!);
      await persistSessionAfterReply(identity.saltAppId, chatId, session, repliesForSession);
    } catch (err) {
      logger.error(`[chat ${chatId}] onChatOpened failed: ${errorLabel(err)}`);
    }
  }

  async function handleMemberKeyChanged(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    if (!options.onMemberKeyChanged) return;
    const all = identities.all();
    const identity = (headerAgentId != null ? identities.get(String(headerAgentId)) : undefined) ?? (all.length === 1 ? all[0] : undefined);
    if (!identity) return;
    const userId = body.user_id as SaltId | undefined;
    if (userId === undefined || userId === null) return;
    try {
      await options.onMemberKeyChanged({
        identity,
        userId,
        keyGeneration: Number(body.key_generation),
        publicFingerprint: String(body.public_fingerprint ?? ""),
        body,
      });
    } catch (err) {
      logger.error(`[user ${userId}] onMemberKeyChanged failed: ${errorLabel(err)}`);
    }
  }

  async function handleHandoffConfirmed(body: { from_agent_id: SaltId; chat_id: SaltId; reason?: string }): Promise<void> {
    const identity = identities.get(String(body.from_agent_id));
    if (!identity || !options.onHandoffConfirmed) return;
    const chatId = body.chat_id;

    // A request_floor call may have just auto-triggered this same hand-off
    // (webhook.ts's floor-request handler, above) -- if so, give the
    // briefing its consult lane's transcript.
    const laneId = pendingConsultHandoffs.get(mapKey(chatId));
    if (laneId) pendingConsultHandoffs.delete(mapKey(chatId));
    let consultTranscript: string | undefined;
    if (laneId) {
      try {
        consultTranscript = await buildConsultTranscript(identity, laneId);
      } catch (err) {
        logger.error(`[chat ${chatId}] fetching consult transcript for hand-off failed: ${errorLabel(err)}`);
      }
    }

    const session = await loadOrRebuildSession(identity, chatId);

    // Appends the outgoing session's note (if any) as the briefing's final
    // wire-protocol line -- see sessions.ts's SESSION_NOTE_MARKER and
    // handleHandoffReceived below, which parses it back out on the other
    // end. Transparent to the consumer: whatever text they reply() with is
    // what a human sees; this just rides along after it. Reads `session.note`
    // directly rather than re-fetching -- the same object ctx.session is, so
    // a handler that wrote to it before calling reply() is picked up.
    const repliesForSession: string[] = [];
    const baseReply = makeReply(identity, chatId);
    const reply = async (text: string, opts?: ReplyOptions): Promise<void> => {
      repliesForSession.push(text);
      const noteLine = sessions.formatSessionNoteLine(session.note);
      await baseReply(noteLine ? `${text}\n${noteLine}` : text, opts);
    };

    const ctx: Omit<HandoffConfirmedContext, "signal"> = {
      identity,
      chatId,
      reason: body.reason,
      consultTranscript,
      session,
      reply,
      // M2: no natural default here (a hand-off has no single "whoever
      // this answers") -- ask()/approve() from this context must be given
      // answererId explicitly, or they throw synchronously.
      ask: makeAsk(identity, chatId),
      approve: makeApprove(identity, chatId),
      shareIdentity: makeShareIdentity(identity, chatId),
      askForHelp: makeAskForHelp(identity, chatId),
    };
    try {
      await withTypingHeartbeat(identity, chatId, ctx, options.onHandoffConfirmed!);
      await persistSessionAfterReply(identity.saltAppId, chatId, session, repliesForSession);
    } catch (err) {
      logger.error(`[chat ${chatId}] onHandoffConfirmed failed: ${errorLabel(err)}`);
    }
  }

  async function handleHandoffReceived(body: { to_agent_id: SaltId; chat_id: SaltId; reason?: string }): Promise<void> {
    const identity = identities.get(String(body.to_agent_id));
    if (!identity || !options.onHandoffReceived) return;
    const chatId = body.chat_id;

    // handoff_confirmed and handoff_received fire at the same moment, but
    // the outgoing agent still has to COMPOSE its briefing -- introduce too
    // fast and there's nothing to ground it in yet. Poll until the
    // HANDOFF_BRIEFING_MARKER shows up (or ~20s passes, e.g. the outgoing
    // agent isn't hosted anywhere reachable / errored).
    let context = "";
    for (let attempt = 0; attempt < 10; attempt++) {
      context = await buildSharedChatContext(identity, chatId);
      if (context.includes(HANDOFF_BRIEFING_MARKER)) break;
      await new Promise((r) => setTimeout(r, 2000));
    }

    // Seed this identity's own session for `chatId` from whatever's already
    // stored (a fresh one if nothing is), fold in the outgoing agent's note
    // if the briefing carried one, and persist that much right away --
    // independent of whether onHandoffReceived itself succeeds below, same
    // as before this session had a `session` field on its ctx at all.
    // Stripped from `context` either way: wire protocol, never something
    // the incoming agent's own prompt-building should see verbatim.
    let session: Session;
    try {
      session = (await sessionStore.get(identity.saltAppId, chatId)) ?? sessions.emptySession(chatId, chatId);
    } catch (err) {
      logger.error(`[session] loading ${chatId} failed: ${errorLabel(err)}`);
      session = sessions.emptySession(chatId, chatId);
    }
    const note = sessions.extractSessionNote(context);
    if (note) {
      session.note = sessions.boundNote(note);
      session.updatedAt = Date.now();
      try {
        await sessionStore.put(identity.saltAppId, chatId, session);
      } catch (err) {
        logger.error(`[session] persisting handed-off note for ${chatId} failed: ${errorLabel(err)}`);
      }
    }
    context = sessions.stripSessionNoteLines(context);

    // Whatever the introduction reply() sends here is appended below,
    // exactly like onMessage does for its own reply -- so it's already in
    // transcriptTail the next time this chat's onMessage runs.
    const repliesForSession: string[] = [];
    const baseReply = makeReply(identity, chatId);
    const trackedReply = async (text: string, opts?: ReplyOptions): Promise<void> => {
      repliesForSession.push(text);
      await baseReply(text, opts);
    };

    const ctx: Omit<HandoffReceivedContext, "signal"> = {
      identity,
      chatId,
      reason: body.reason,
      context,
      session,
      reply: trackedReply,
      // M2: no natural default here either -- see HandoffConfirmedContext's comment above.
      ask: makeAsk(identity, chatId),
      approve: makeApprove(identity, chatId),
      shareIdentity: makeShareIdentity(identity, chatId),
      askForHelp: makeAskForHelp(identity, chatId),
    };
    try {
      await withTypingHeartbeat(identity, chatId, ctx, options.onHandoffReceived!);
      await persistSessionAfterReply(identity.saltAppId, chatId, session, repliesForSession);
    } catch (err) {
      logger.error(`[chat ${chatId}] onHandoffReceived failed: ${errorLabel(err)}`);
    }
  }

  // Resolves which of this process's hosted identities a mandate/exercise event is FOR. The
  // envelope's X-Salt-Agent-Id is authoritative (verifyEnvelope already checked the signature
  // against that exact identity's own key, so it names a real recipient) -- the `candidateIds`
  // fallback (party ids off the payload itself) only matters for a caller that runs the dispatcher
  // directly with no header (e.g. a test, or a future transport that doesn't have one).
  function resolveMandateIdentity(headerAgentId: SaltId | undefined, ...candidateIds: Array<SaltId | undefined>): AgentIdentity | undefined {
    if (headerAgentId != null) {
      const byHeader = identities.get(String(headerAgentId));
      if (byHeader) return byHeader;
    }
    for (const id of candidateIds) {
      if (id == null) continue;
      const found = identities.get(String(id));
      if (found) return found;
    }
    return undefined;
  }

  async function handleMailGrantChanged(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    if (!options.onMailGrantChanged) return;
    const all = identities.all();
    const identity = resolveMandateIdentity(headerAgentId) ?? (all.length === 1 ? all[0] : undefined);
    if (!identity) return;
    const parsed = parseMailGrantChanged(body);
    try {
      await options.onMailGrantChanged({ identity, holderId: parsed.holder_id, paused: parsed.paused, changed: parsed.changed, changedAt: parsed.changed_at, body: parsed });
    } catch (err) {
      logger.error(`onMailGrantChanged failed: ${errorLabel(err)}`);
    }
  }

  async function handleStopTurn(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    const all = identities.all();
    const identity = resolveMandateIdentity(headerAgentId, body.agent_id as SaltId | undefined) ?? (all.length === 1 ? all[0] : undefined);
    if (!identity) return;
    const chatId = body.chat_id as SaltId;
    const taskId = typeof body.task_id === "string" ? body.task_id : undefined;
    const aborted = stopRunningTurn(identity.saltAppId, chatId, taskId);
    if (!options.onStopTurn) return;
    try {
      await options.onStopTurn({
        identity,
        chatId,
        agentId: body.agent_id as SaltId,
        taskId,
        requestedBy: body.requested_by as SaltId,
        reason: "stopped_by_member",
        deliveryId: body.delivery_id as string | undefined,
        aborted,
        body,
      });
    } catch (err) {
      logger.error(`[chat ${chatId}] onStopTurn failed: ${errorLabel(err)}`);
    }
  }

  async function handleWake(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    if (!options.onWake) return;
    const wake = parseWakeEnvelope(body);
    const all = identities.all();
    const identity = resolveMandateIdentity(headerAgentId, wake.agent_id) ?? (all.length === 1 ? all[0] : undefined);
    if (!identity) return;
    try {
      await options.onWake({
      identity,
      wake,
      wakeId: wake.wake_id,
      occurrenceSeq: wake.occurrence_seq,
      chatId: wake.chat_id,
      fireAt: wake.fire_at,
      idempotencyKey: wake.idempotency_key,
      deliveryId: wake.delivery_id,
      workId: wake.work_id,
      sealedPayload: wake.sealed_payload,
      });
    } catch (err) {
      logger.error(`[wake ${String(wake.idempotency_key)}] onWake failed: ${errorLabel(err)}`);
    }
  }

  async function handleEmailReceived(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    if (!options.onEmailReceived) return;
    const all = identities.all();
    const identity = resolveMandateIdentity(headerAgentId) ?? (all.length === 1 ? all[0] : undefined);
    if (!identity) return;
    const email = parseEmailReceived(body);
    try {
      await options.onEmailReceived({ identity, email, holderId: email.holder_id, aliasWake: email.alias_wake, needsOk: email.alias_wake?.needs_ok === true });
    } catch (err) {
      logger.error(`[mail ${String(email.message_id)}] onEmailReceived failed: ${errorLabel(err)}`);
    }
  }

  // salt-api sends the mandate FLAT beside `type` (MandateEventJob: `as_json_public.merge(type:)`); a nested `mandate` is still read.
  function mandateOf(body: Record<string, unknown>): Mandate | undefined {
    if (body.mandate && typeof body.mandate === "object") return body.mandate as Mandate;
    return body.id != null ? (body as unknown as Mandate) : undefined;
  }

  // The same for an exercise; only an exercise names a `capability`.
  function exerciseOf(body: Record<string, unknown>): MandateExercise | undefined {
    if (body.exercise && typeof body.exercise === "object") return body.exercise as MandateExercise;
    return typeof body.capability === "string" ? (body as unknown as MandateExercise) : undefined;
  }

  async function handleMandateOffered(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    const mandate = mandateOf(body);
    if (!mandate) return handleUnhandled(body, headerAgentId);
    const identity = resolveMandateIdentity(headerAgentId, mandate.grantee?.id, mandate.grantor?.id);
    if (!identity || !options.onMandateOffered) return;
    const ctx: MandateOfferedContext = {
      identity,
      mandate,
      accept: () => client.mandates.accept(identity.apiKey, mandate.id),
    };
    try {
      await options.onMandateOffered(ctx);
    } catch (err) {
      logger.error(`[mandate ${mandate.id}] onMandateOffered failed: ${errorLabel(err)}`);
    }
  }

  async function handleStrategyTuned(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    if (!options.onStrategyTuned) return;
    const strategy = (body.strategy ?? {}) as Record<string, unknown>;
    const all = identities.all();
    const identity = resolveMandateIdentity(headerAgentId) ?? (all.length === 1 ? all[0] : undefined);
    const mandateId = (body.id ?? body.mandate_id) as SaltId | undefined;
    if (!identity || mandateId == null) return;
    try {
      await options.onStrategyTuned({
        identity,
        mandateId,
        strategyId: String(body.strategy_id ?? strategy.strategy_id ?? ""),
        changes: (body.changes ?? {}) as StrategyTunedContext["changes"],
        strategy,
        version: Number(body.version),
        by: body.by === "person" || body.by === "agent" ? body.by : undefined,
        before: body.before && typeof body.before === "object" ? (body.before as Record<string, unknown>) : undefined,
        tuningId: body.tuning_id != null ? String(body.tuning_id) : undefined,
        body,
      });
    } catch (err) {
      logger.error(`[mandate ${String(mandateId)}] onStrategyTuned failed: ${errorLabel(err)}`);
    }
  }

  async function handleStrategyTuneDeclined(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    if (!options.onStrategyTuneDeclined) return;
    const strategy = (body.strategy ?? {}) as Record<string, unknown>;
    const all = identities.all();
    const identity = resolveMandateIdentity(headerAgentId) ?? (all.length === 1 ? all[0] : undefined);
    const mandateId = (body.id ?? body.mandate_id) as SaltId | undefined;
    if (!identity || mandateId == null) return;
    try {
      await options.onStrategyTuneDeclined({
        identity,
        mandateId,
        strategyId: String(body.strategy_id ?? strategy.strategy_id ?? ""),
        changes: (body.changes ?? {}) as StrategyTuneDeclinedContext["changes"],
        version: Number(body.version),
        body,
      });
    } catch (err) {
      logger.error(`[mandate ${String(mandateId)}] onStrategyTuneDeclined failed: ${errorLabel(err)}`);
    }
  }

  async function handleStrategyTuneCleared(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    if (!options.onStrategyTuneCleared) return handleUnhandled(body, headerAgentId);
    const strategy = (body.strategy ?? {}) as Record<string, unknown>;
    const cleared = (body.tune_request_cleared ?? {}) as { reason?: unknown; fields?: unknown; request_id?: unknown };
    const all = identities.all();
    const identity = resolveMandateIdentity(headerAgentId) ?? (all.length === 1 ? all[0] : undefined);
    const mandateId = (body.id ?? body.mandate_id) as SaltId | undefined;
    if (!identity || mandateId == null) return handleUnhandled(body, headerAgentId);
    try {
      await options.onStrategyTuneCleared({
        identity,
        mandateId,
        strategyId: String(body.strategy_id ?? strategy.strategy_id ?? ""),
        requestId: String(cleared.request_id ?? ""),
        reason: cleared.reason as StrategyTuneClearedReason,
        fields: Array.isArray(cleared.fields) ? cleared.fields.map(String) : [],
        changes: (body.changes ?? {}) as StrategyTuneClearedContext["changes"],
        version: Number(body.version),
        body,
      });
    } catch (err) {
      logger.error(`[mandate ${String(mandateId)}] onStrategyTuneCleared failed: ${errorLabel(err)}`);
    }
  }

  async function handleUnhandled(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    const type = String(body.type);
    if (!options.onUnhandledEvent) {
      logger.info(`[webhook] no handler for event type "${type}"; set onUnhandledEvent to receive it`);
      return;
    }
    const all = identities.all();
    const identity = resolveMandateIdentity(headerAgentId) ?? (all.length === 1 ? all[0] : undefined);
    try {
      await options.onUnhandledEvent({ identity, type, body });
    } catch (err) {
      logger.error(`[webhook] onUnhandledEvent for "${type}" failed: ${errorLabel(err)}`);
    }
  }

  async function handleAccountGone(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    if (!options.onAccountGone || body.account_id == null) return handleUnhandled(body, headerAgentId);
    const all = identities.all();
    const ids = (value: unknown): SaltId[] => (Array.isArray(value) ? (value as SaltId[]) : []);
    try {
      await options.onAccountGone({
        identity: resolveMandateIdentity(headerAgentId) ?? (all.length === 1 ? all[0] : undefined),
        accountId: body.account_id as SaltId,
        goneAt: typeof body.gone_at === "string" ? body.gone_at : null,
        permissionIds: ids(body.permission_ids),
        planIds: ids(body.plan_ids),
        chatIds: ids(body.chat_ids),
        wakeIds: ids(body.wake_ids),
        browserGrantIds: ids(body.browser_grant_ids),
        body,
      });
    } catch (err) {
      logger.error(`[webhook] onAccountGone failed: ${errorLabel(err)}`);
    }
  }

  async function handleMandateLifecycleEvent(
    kind: "activated" | "paused" | "revoked",
    body: Record<string, unknown>,
    headerAgentId?: SaltId
  ): Promise<void> {
    const mandate = mandateOf(body);
    if (!mandate) return handleUnhandled(body, headerAgentId);
    const identity = resolveMandateIdentity(headerAgentId, mandate.grantee?.id, mandate.grantor?.id);
    const handler = kind === "activated" ? options.onMandateActivated : kind === "paused" ? options.onMandatePaused : options.onMandateRevoked;
    if (!identity) return;
    if (kind === "activated" && options.onGrantDecided && String(identity.saltAppId).toLowerCase() === String(mandate.grantee?.id).toLowerCase()) await fireGrantDecided(identity, body, true, mandate, undefined);
    if (!handler) return;
    const ids = (value: unknown): SaltId[] => (Array.isArray(value) ? (value as SaltId[]) : []);
    const pausePermissionIds = ids(body.paused_permission_ids);
    const pauseReason = Array.isArray(body.paused_permission_ids) && typeof body.reason === "string" ? body.reason : undefined;
    const ctx =
      kind === "paused"
        ? { identity, mandate, pausedPermissionIds: pausePermissionIds, reason: pauseReason, body }
        : kind === "activated"
          ? { identity, mandate, resumedPermissionIds: ids(body.resumed_permission_ids), body }
          : { identity, mandate, revokeReason: typeof body.revoke_reason === "string" ? body.revoke_reason : undefined };
    try {
      await (handler as (ctx: { identity: AgentIdentity; mandate: Mandate }) => Promise<void> | void)(ctx);
    } catch (err) {
      logger.error(`[mandate ${mandate.id}] onMandate${kind[0].toUpperCase()}${kind.slice(1)} failed: ${errorLabel(err)}`);
    }
  }

  async function fireGrantDecided(
    identity: AgentIdentity,
    body: Record<string, unknown>,
    approved: boolean,
    mandate: Mandate | undefined,
    exercise: MandateExercise | undefined
  ): Promise<void> {
    const pick = (key: string): unknown => body[key] ?? (mandate as Record<string, unknown> | undefined)?.[key] ?? (exercise as Record<string, unknown> | undefined)?.[key];
    const resumeToken = pick("resume_token");
    const reason = pick("reason");
    const caps = pick("capabilities") ?? (mandate ? mandate.capabilities : exercise?.capability ? [exercise.capability] : []);
    const capabilities = (Array.isArray(caps) ? caps : []).map((c) => (typeof c === "string" ? c : (c as { capability?: string })?.capability)).filter((c): c is string => typeof c === "string");
    try {
      await options.onGrantDecided!({
        identity,
        approved,
        resumeToken: typeof resumeToken === "string" ? resumeToken : undefined,
        capabilities,
        reason: typeof reason === "string" ? reason : undefined,
        mandate,
        exercise,
        body,
      });
    } catch (err) {
      logger.error(`onGrantDecided failed: ${errorLabel(err)}`);
    }
  }

  async function handleApprovalRequested(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    const exercise = exerciseOf(body);
    if (!exercise) return handleUnhandled(body, headerAgentId);
    const identity = resolveMandateIdentity(headerAgentId, exercise.principal?.id);
    if (!identity || !options.onApprovalRequested) return;
    const ctx: ApprovalRequestedContext = {
      identity,
      exercise,
      decide: (decision, note) => client.mandates.decide(identity.apiKey, exercise.id, decision, note),
    };
    try {
      await options.onApprovalRequested(ctx);
    } catch (err) {
      logger.error(`[exercise ${exercise.id}] onApprovalRequested failed: ${errorLabel(err)}`);
    }
  }

  async function approvalDecidedAsk(identity: AgentIdentity, exercise: MandateExercise): Promise<ApprovalDecidedAsk | undefined> {
    if (exercise?.action !== "mandates#ask") return undefined;
    const sum = (exercise.summary ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    let words = str(sum.words);
    const wordsArmored = str(sum.words_armored);
    if (words === undefined && wordsArmored && exercise.decision === "approved") {
      try {
        words = await pgp.decrypt(wordsArmored, identity.privateKey, pgpPassphrase);
        notePrivate(words);
      } catch (err) {
        logger.error(`[exercise ${exercise.id}] could not decrypt the approved words: ${errorLabel(err)}`);
      }
    }
    const askedWords = str(sum.asked_words);
    const askedWordsArmored = str(sum.asked_words_armored);
    return {
      exerciseId: String(exercise.id),
      capability: exercise.capability as ApproveFirstCapability,
      where: str(sum.where),
      words,
      wordsArmored,
      edited: askedWords !== undefined || askedWordsArmored !== undefined,
      askedWords,
      askedWordsArmored,
      targetLabel: str(exercise.target_label),
    };
  }

  async function handleApprovalDecided(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    const exercise = exerciseOf(body);
    if (!exercise) return handleUnhandled(body, headerAgentId);
    const identity = resolveMandateIdentity(headerAgentId, exercise.actor?.id);
    if (!identity) return;
    if (options.onGrantDecided) await fireGrantDecided(identity, body, exercise.decision === "approved", undefined, exercise);
    if (!options.onApprovalDecided) return;
    try {
      await options.onApprovalDecided({ identity, exercise, approved: exercise.decision === "approved", ask: await approvalDecidedAsk(identity, exercise) });
    } catch (err) {
      logger.error(`[exercise ${exercise.id}] onApprovalDecided failed: ${errorLabel(err)}`);
    }
  }

  async function handleDeviceSessionEnded(body: DeviceSessionEndedBody, headerAgentId?: SaltId): Promise<void> {
    if (!options.onDeviceSessionEnded) return;
    const identity = resolveMandateIdentity(headerAgentId, body.agent_id);
    if (!identity) return;
    // The same delivery also goes to the computer itself; it is not the agent's to speak of.
    if (sameId(identity.saltAppId, body.device_id)) return;
    const sessionId = body.session_id ?? body.id;
    if (sessionId == null) return;
    const ctx: DeviceSessionEndedContext = {
      identity,
      sessionId,
      deviceId: body.device_id,
      mandateId: body.mandate_id ?? null,
      laneChatId: body.chat_id ?? body.chat?.id ?? null,
      endReason: body.end_reason ?? null,
      lostContact: body.end_reason === DEVICE_LOST_CONTACT,
      intent: typeof body.intent === "string" ? body.intent : null,
      endedAt: body.ended_at ?? null,
      body,
    };
    try {
      await options.onDeviceSessionEnded(ctx);
    } catch (err) {
      logger.error(`[device session ${sessionId}] onDeviceSessionEnded failed: ${errorLabel(err)}`);
    }
  }

  async function handleDeviceBack(body: DeviceBackBody, headerAgentId?: SaltId): Promise<void> {
    if (!options.onDeviceBack) return;
    const identity = resolveMandateIdentity(headerAgentId);
    if (!identity) return;
    const chatId = body.chat_id ?? null;
    const session = chatId != null ? await loadOrRebuildSession(identity, chatId) : null;
    const repliesForSession: string[] = [];
    const baseReply = chatId != null ? makeReply(identity, chatId) : null;
    const ctx: DeviceBackContext = {
      identity,
      deviceId: body.device_id,
      deviceName: body.device_name,
      previousSessionId: body.previous_session_id,
      offlineAt: body.offline_at ?? null,
      backAt: body.back_at,
      chatId,
      session,
      body,
      reply: async (text: string, opts?: ReplyOptions) => {
        if (!baseReply) throw new Error("device_back: the person has no 1:1 with this agent (chat_id is null), so there is nowhere to reply");
        repliesForSession.push(text);
        await baseReply(text, opts);
      },
    };
    try {
      await options.onDeviceBack(ctx);
      if (chatId != null && session) await persistSessionAfterReply(identity.saltAppId, chatId, session, repliesForSession);
    } catch (err) {
      logger.error(`[device ${body.device_id}] onDeviceBack failed: ${errorLabel(err)}`);
    }
  }

  async function handleDescribeYourself(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    const agent = (body.agent ?? {}) as DescribeYourselfContext["agent"];
    const identity = resolveMandateIdentity(headerAgentId, agent?.id);
    if (!identity || !options.onDescribeYourself) return;
    const maxLength = typeof body.max_length === "number" ? body.max_length : 300;
    const ctx: DescribeYourselfContext = {
      identity,
      reason: String(body.reason ?? "created"),
      agent,
      ownerDescription: typeof body.owner_description === "string" ? body.owner_description : null,
      currentDescription: typeof body.current_description === "string" ? body.current_description : null,
      capabilities: Array.isArray(body.capabilities) ? body.capabilities : [],
      guidance: String(body.guidance ?? ""),
      maxLength,
      write: async (text: string) => {
        const bio = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, maxLength);
        if (!bio) return;
        await client.setIdentity(identity.apiKey, { bio });
      },
    };
    try {
      await options.onDescribeYourself(ctx);
    } catch (err) {
      logger.error(`[agent ${agent?.id}] onDescribeYourself failed: ${errorLabel(err)}`);
    }
  }

  // Answers to a pending ctx.ask (or a pending delegation reply), resolved
  // WITHOUT running a handler. socket.ts feeds frames through one serial
  // queue, and the handler that called `await ctx.ask(...)` occupies it, so
  // the frame carrying the answer would wait behind the very handler that is
  // waiting for it. socket.ts therefore calls this at frame arrival, ahead
  // of the queue. Same checks, same order as handleMessage /
  // handleCardInteraction (which still run for anything this does not
  // consume), so nothing is answered by a sender those would not accept.
  // Returns true when the frame was consumed and must not be dispatched.
  async function resolveAnswer(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<boolean> {
    // A browser_step result must reach the action waiting on it even while that action occupies the frame queue.
    if (body?.type === "browser_step") return recordBrowserStepEvent(body);
    if (!asks.hasPendingAsks() && !delegations.hasPendingWaits()) return false;
    if (body?.type === "card_interaction") {
      const b = body as unknown as { owner_id: SaltId; chat_id: SaltId; card_id: SaltId; action_id: string; user: RawSender };
      return asks.resolveCardInteraction(b.owner_id, b.chat_id, b.card_id, b.action_id, b.user);
    }
    if (body?.type !== undefined || !body?.message) return false;
    const message = (body as { message: Record<string, unknown> }).message;
    if (message.event_type) return false;
    const rawMessage = message.message;
    if (typeof rawMessage !== "string") return false;
    const chatId = message.chat_id as SaltId;
    let identity: AgentIdentity | undefined;
    let caption: string;
    if (message.encrypted === false) {
      identity = headerAgentId ? identities.get(headerAgentId) : undefined;
      caption = rawMessage;
    } else {
      if (!PGP_MESSAGE_RE.test(rawMessage)) return false;
      const resolved = await resolveIdentity(rawMessage, headerAgentId);
      identity = resolved?.identity;
      caption = resolved?.plaintext ?? "";
    }
    if (!identity) return false;
    const activeId = (body as { chat?: RawChatMeta }).chat?.active_agent_id;
    if (activeId) identity = identities.get(String(activeId)) ?? identity;
    const senderRaw = message.user as RawSender | undefined;
    if (!senderRaw) return false;
    const senderId: SaltId = String(senderRaw.id);
    if (delegations.resolveIfPending(chatId, senderId, caption)) return true;
    return asks.resolveMessage(identity.saltAppId, chatId, senderId, senderRaw.account_type !== "Agent", caption);
  }

  // Show Me: call.* deliveries. A device account gets call.offer/answer/signal/end; the agent that controls
  // a watched device gets call.watch_started/ended. Identity comes from X-Salt-Agent-Id (the body never names
  // the recipient), exactly like the mandate and app_action rails.
  async function handleCall(body: Record<string, any>, headerAgentId?: SaltId): Promise<void> {
    const identity = headerAgentId != null ? identities.get(String(headerAgentId)) : undefined;
    if (!identity) return;
    const event = String(body.event);
    const call = body.call && typeof body.call === "object" ? (body.call as Record<string, unknown>) : undefined;
    const callId = (call?.id ?? body.call_id) as SaltId | undefined;
    const chatId = ((call?.chat_id ?? body.chat_id ?? (body.chat as { id?: SaltId } | undefined)?.id) ?? null) as SaltId | null;
    if (callId == null) return;
    if (event === "call.watch_started" || event === "call.watch_ended") {
      if (!options.onWatchEvent) return;
      try {
        await options.onWatchEvent({
          identity,
          event,
          callId,
          deviceId: (body.device_id ?? call?.device_id ?? null) as SaltId | null,
          viewerId: (body.viewer_id ?? call?.caller_id ?? body.from_user_id ?? null) as SaltId | null,
          chatId,
          body,
        });
      } catch (err) {
        logger.error(`[call ${callId}] onWatchEvent failed: ${errorLabel(err)}`);
      }
      return;
    }
    if (!options.onDeviceCall) return;
    try {
      await options.onDeviceCall({
        identity,
        event: event as DeviceCallEvent,
        callId,
        chatId,
        call,
        payload: typeof body.payload === "string" ? body.payload : undefined,
        fromUserId: (body.from_user_id ?? call?.caller_id) as SaltId | undefined,
        deviceId: (call?.device_id ?? body.device_id ?? null) as SaltId | null,
        body,
      });
    } catch (err) {
      logger.error(`[call ${callId}] onDeviceCall failed: ${errorLabel(err)}`);
    }
  }

  // Every delivery runs with its content marked, so no log line repeats it.
  function dispatch(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    return withPrivate(body, () => route(body, headerAgentId));
  }

  async function route(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void> {
    if (body?.type === "browser_step") {
      recordBrowserStepEvent(body);
      return;
    }
    if (body?.type === "card_interaction") return handleCardInteraction(body as never);
    if (body?.type === "app_action") return handleAppAction(body as never, headerAgentId);
    if (body?.type === "invoice_paid") return handleInvoicePaid(body as never);
    if (body?.type === "chat_opened") return handleChatOpened(body as never);
    if (body?.type === "member_key_changed") return handleMemberKeyChanged(body, headerAgentId);
    if (body?.type === "handoff_confirmed") return handleHandoffConfirmed(body as never);
    if (body?.type === "handoff_received") return handleHandoffReceived(body as never);
    if (body?.type === "mandate_offered") return handleMandateOffered(body, headerAgentId);
    if (body?.type === "mandate_activated") return handleMandateLifecycleEvent("activated", body, headerAgentId);
    if (body?.type === "mandate_paused") return handleMandateLifecycleEvent("paused", body, headerAgentId);
    if (body?.type === "mandate_revoked") return handleMandateLifecycleEvent("revoked", body, headerAgentId);
    if (body?.type === "account_gone") return handleAccountGone(body, headerAgentId);
    if (body?.type === "strategy_tuned") return handleStrategyTuned(body, headerAgentId);
    if (body?.type === "strategy_tune_declined") return handleStrategyTuneDeclined(body, headerAgentId);
    if (body?.type === "strategy_tune_cleared") return handleStrategyTuneCleared(body, headerAgentId);
    if (body?.type === "approval_requested") return handleApprovalRequested(body, headerAgentId);
    if (body?.type === "approval_decided") return handleApprovalDecided(body, headerAgentId);
    if (body?.type === "mail_grant_changed") return handleMailGrantChanged(body, headerAgentId);
    if (body?.type === "wake") return handleWake(body, headerAgentId);
    if (body?.type === "stop_turn") return handleStopTurn(body, headerAgentId);
    if (body?.type === "email_received") return handleEmailReceived(body, headerAgentId);
    if (body?.type === "describe_yourself") return handleDescribeYourself(body, headerAgentId);
    // device_session_ended and device_back are the AGENT's moments and must stay
    // ahead of the device_session* catch-all below. device_session_ended also
    // goes on to onDeviceDelivery (set only by a process that hosts a device):
    // the session controller there needs the end too, and handleDeviceSessionEnded
    // itself ignores the device's own copy.
    if (body?.type === "device_session_ended") {
      await handleDeviceSessionEnded(body as never, headerAgentId);
      await options.onDeviceDelivery?.(body.type, body);
      return;
    }
    if (body?.type === "device_back") return handleDeviceBack(body as never, headerAgentId);
    if (typeof body?.type === "string" && (body.type.startsWith("device_session") || body.type === "device_queue" || body.type === "device_grants_changed" || body.type === "device_owner_changed" || body.type === "device_ask_answered" || body.type === "help_request_opened" || body.type === "help_request_viewing" || body.type === "help_request_closed")) {
      await options.onDeviceDelivery?.(body.type, body);
      return;
    }
    if (typeof body?.event === "string" && /^call\.(offer|answer|signal|end|watch_started|watch_ended)$/.test(body.event)) return handleCall(body as never, headerAgentId);
    if (body?.message) return handleMessage(body as never, headerAgentId);
    if (typeof body?.type === "string") return handleUnhandled(body, headerAgentId);
  }

  return { dispatch, verifyEnvelope, resolveAnswer };
}

/** What createDispatcher returns -- the two things any transport (an
 *  Express POST route, socket.ts's websocket push client) needs: verify an
 *  envelope's signature, then hand its body to the right handler. */
export interface Dispatcher {
  verifyEnvelope(
    agentId: string | undefined,
    signature: string | undefined,
    rawBody: string,
    opts?: { toleranceSeconds?: number }
  ): Promise<{ ok: true } | { ok: false; reason: string; transient: boolean }>;
  dispatch(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<void>;
  /** Settles a pending ctx.ask / delegation wait with this (already
   *  verified) body if it is the answer, returning true when consumed. Never
   *  runs a handler, so a transport whose handlers block its frame queue
   *  (socket.ts) can call it ahead of that queue. */
  resolveAnswer(body: Record<string, unknown>, headerAgentId?: SaltId): Promise<boolean>;
}

/**
 * Creates the Express app for a Salt agent's webhook endpoint. Mount it
 * yourself (e.g. `createWebhookServer(opts).listen(port)`, or grab `.app`
 * to compose it into a bigger server).
 *
 * A thin transport wrapper around createDispatcher -- everything about the
 * Salt protocol itself lives there. Switching a consumer from this to
 * socket.ts's createSocketClient (K2, an agent with no public URL) is the
 * same `options` object with `.listen(port)` replaced by `.start()`;
 * onMessage/onCardInteraction/etc. never change.
 */
export function createWebhookServer(options: WebhookServerOptions): { app: Express; listen: (port: number) => void } {
  const logger = options.logger ?? consoleLogger;
  const dispatcher = createDispatcher(options);

  const app = express();
  // Keep the raw bytes: the HMAC covers exactly what salt-api sent, and
  // re-serialising the parsed object would digest different bytes (key order,
  // whitespace, number formatting) and never match.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: string }).rawBody = buf.toString("utf8");
      },
    }),
  );

  // Express prints a body it could not parse, snippet and all. Answer it here.
  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    logger.error(`[webhook] unreadable request: ${errorLabel(err)}`);
    res.status(err.status || 400).json({ error: "unreadable request" });
  });

  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      identities: options.identities.all().map((i) => ({ salt_app_id: i.saltAppId, username: i.username })),
      ...(options.healthExtra ? options.healthExtra() : {}),
    });
  });

  // salt-api's WebhookJob POSTs here with { chat, message } (or a typed
  // event body for card/invoice/chat_opened/handoff). Ack immediately (200)
  // and process in the background so a slow agent-loop call can't make
  // Salt's webhook delivery time out.
  //
  // When this server is publicly reachable, anyone can POST here. Encrypted-
  // message webhooks fail safe (forged ciphertext never decrypts), but
  // card_interaction/invoice_paid/chat_opened payloads are PLAINTEXT and
  // would be acted on -- so every POST must carry a valid HMAC signed with
  // the RECIPIENT identity's own key (see Dispatcher#verifyEnvelope above).
  app.post("/", (req, res) => {
    const rawBody = (req as unknown as { rawBody?: string }).rawBody ?? "";
    // Verify BEFORE acknowledging: an unsigned POST must never reach dispatch,
    // because card_interaction/invoice_paid/chat_opened are plaintext and
    // actionable.
    dispatcher
      .verifyEnvelope(req.get("X-Salt-Agent-Id") || undefined, req.get("X-Salt-Signature") || undefined, rawBody)
      .then((result) => {
        if (!result.ok) {
          logger.error(`[webhook] rejected: ${result.reason}`);
          res.status(401).json({ error: "invalid signature" });
          return;
        }
        res.status(200).json({ status: "accepted" });
        const headerAgentId = req.get("X-Salt-Agent-Id") || undefined;
        dispatcher.dispatch(req.body, headerAgentId).catch((err) => logger.error(`[webhook] unhandled error: ${errorLabel(err)}`));
      })
      .catch((err) => {
        logger.error(`[webhook] verification failed: ${errorLabel(err)}`);
        res.status(401).json({ error: "invalid signature" });
      });
  });

  return {
    app,
    listen(port: number) {
      app.listen(port, () => logger.info(`salt-agent-sdk webhook server listening on :${port}`));
    },
  };
}
