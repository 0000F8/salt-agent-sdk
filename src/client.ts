// Typed REST client for the Salt platform API (salt-api). Ported from
// salt-claude-agent/src/salt.js, generalized to not depend on a global
// config singleton -- callers construct a client bound to a host, then pass
// each identity's own api-key per call (a process can act as more than one
// Salt agent: the primary identity, plus any it spawns via createAgent).

import { checkHandlesWith, HandleCheckError, type HandleStatus } from "./handleCheck.js";
import { accountsExistRefusal, accountsExistWith, ACCOUNTS_EXIST_PATH, type AccountsExist } from "./accountsExist.js";
import { takeBack, CANCEL_TRANSFER_NEXT, WITHDRAW_ACCESS_NEXT, WITHDRAW_MANDATE_NEXT, WITHDRAW_TUNE_NEXT } from "./takeBack";
import { PlanChangedError, TuneRequestPendingError } from "./planRefusals";
import {
  workItemPath,
  workListQuery,
  workReportBody,
  workStopPath,
  WORK_STOP_CODES,
  WorkStopError,
  WorkGuestError,
  type StopWorkOptions,
  type StopWorkResult,
  type GetWorkItemOptions,
  type ListWorkOptions,
  type ReportWorkParams,
  type WorkItem,
  type WorkItemKind,
  type WorkItemPage,
  type WorkPage,
} from "./workList";
import { TurnStoppedError, TurnQueueError, TURN_QUEUE_REASONS, type ChatQueue, type TypingOptions, type TypingResult } from "./turn.js";
import { createHash, randomUUID } from "node:crypto";
import { sameId, type SaltId } from "./ids.js";
import { SaltApiError } from "./apiError.js";
import { buildMailbox } from "./mailgrant.js";
import { buildFolders } from "./folderArchives.js";
import { buildWakes, buildEffects, buildRoomControl } from "./wakes.js";
import { checkCellChanges, checkMasters, type EmailVerificationResult, type NotificationCellChanges, type NotificationMasters, type NotificationSettings } from "./notificationSettings.js";
import { EmailVerificationError } from "./emailVerification.js";
import { requireBoolean, type ChatArchiveResult, type ChatMuteResult, type ChatReadResult, type UnreadSnapshot } from "./unread.js";

export { SaltApiError };
import {
  parseCardSignatureHeader,
  verifySignedCard,
  type Ed25519Jwk,
  type IdentityClaims,
  type IdentitySections,
  type SignedCard,
} from "./identity.js";
import { resealHeldShare, type HeldRecoveryShare, type RecoveryGuardianInvitation, type RecoveryRequestForGuardian } from "./recovery.js";
import { decryptAttachment, encryptAttachment, encryptFor, isAllowedSendContentType, MAX_ATTACHMENT_BYTES } from "./crypto.js";
import { downloadDecrypted, fileSource, urlSource, uploadEncrypted, STREAM_FORMAT, type FileSource, type LargeFileMeta, type UploadOptions } from "./largeFile.js";
import { buildChatKeyReset, type AgentKeyToRewrap, type IdentitySectionCiphertext, type LinkedDeviceRow, type UserKeysResponse, type VaultRow } from "./keyReset.js";
import { encodeHelp, type HelpReason, type HelpRequest } from "./help.js";
import { buildScreenMarker } from "./screen.js";
import { stat, open as openFile, writeFile } from "node:fs/promises";
import type {
  LiveSession,
  MediaAsset,
  MediaPlaybackCookies,
  PublishBlock,
  StreamCredential,
  UploadPlan,
  UploadVideoOptions,
  VideoEvent,
  VideoFeedPage,
  VideoFeedScope,
  VideoPost,
  VideoUploadSource,
} from "./media.js";

// --- Show Me: asking a person for help (help.ts, salt-api /api/v1/help_requests) ---------------

/** What `client.showScreen` takes. */
export interface ShowScreenParams {
  chatId: SaltId;
  /** The live device session this agent holds. */
  sessionId: string;
  deviceId: string;
  /** One line, at most 200 characters; may be empty. */
  caption?: string;
  selfId?: SaltId;
}

/** What `client.askForHelp` / `ctx.askForHelp` take. The question rides end-to-end encrypted in the 1:1; Salt learns only the reason. */
export interface AskForHelpParams {
  /** The 1:1 with the person. Exactly two non-observer members, else the call is refused before anything is sent. */
  chatId: SaltId;
  /** In plain words, at most 500 characters. */
  question: string;
  reason: HelpReason;
  /** The live device session this question is about; the person's phone then shows the computer's screen. */
  deviceSessionId?: SaltId;
  /** This agent's own account id, when the caller already knows it (saves a `whoAmI` call). */
  selfId?: SaltId;
}

/** `GET /api/v1/help_requests` filters. */
/** What `client.deviceSessions.withdraw` reports. `withdrawn`: the request was waiting (`queued`, or `requested` and not yet
 *  delivered) and is now ended; `not_waiting`: salt-api answered 409, the session is live (or being decided) and is stopped
 *  with the device's stop, not withdrawn; `not_found`: 404, no such session for this agent. `status` is the session's status
 *  after the call when salt-api sent one. */
export interface DeviceSessionWithdrawResult {
  outcome: "withdrawn" | "not_waiting" | "not_found";
  session_id: SaltId;
  status?: string;
  /** salt-api's own sentence on a 409 or 404. */
  message?: string;
}

/** What `client.deviceSessions.stop` reports. `stopped`: the session is ended by you (`end_reason: "stopped_by_agent"`; salt-api
 *  answers 200 the same way when you stop one twice); `already_ended`: it had ended for another reason (see `end_reason`, e.g. the
 *  person stopped it or the lease ran out) before your stop; `not_found`: 404, no such session for this agent. */
export interface DeviceSessionStopResult {
  outcome: "stopped" | "already_ended" | "not_found";
  session_id: SaltId;
  status?: string;
  end_reason?: string;
  message?: string;
}

export interface ListHelpRequestsParams {
  state?: "open" | "all";
  chatId?: SaltId;
  /** Return rows older than this help request id. */
  before?: SaltId;
}

// --- Identity disclosures (R3, identityShare.ts) --------------------------
//
// The ledger row an E2E slice's `POST .../disclosures` writes: who, which
// section KEYS (never a value -- plan section 4, "A disclosure record
// never stores a value"), which chat, when, revoked or not. A row is keyed
// on (subject, recipient, id) -- identityShare.ts's share() generates ONE
// id per share() call and posts it for EVERY recipient, one row each, so
// the id names the whole share rather than a single recipient's row; the
// same id is what the wire SLICE carries, what a single
// setIdentityDisclosureMessage PATCH reaches every row of, and what a
// single revokeIdentityDisclosure call revokes every row of. `message_id`
// is null until that PATCH lands (the row is written BEFORE the message,
// so a 422 here means nothing was ever sent).

export interface IdentityDisclosure {
  id: string;
  section_keys: string[];
  scope: string;
  chat_id: SaltId;
  recipient_id: SaltId;
  message_id?: SaltId | null;
  created_at: string;
  revoked_at?: string | null;
}

export interface PostIdentityDisclosureParams {
  /** Client-generated (crypto.randomUUID()), ONE per share() call and posted for every recipient -- also what rides in the SLICE/DECLINE wire marker's `id=`. The server keys a row on (subject, recipient, id), so the same id with a DIFFERENT recipient_id creates its own row; the same id AND recipient_id together is idempotent (200 with the existing row instead of a second one). */
  id: string;
  section_keys: string[];
  /** Optional since 0.86.1: omitted, salt-api records the narrowest real scope; named, it is held to per section. */
  scope?: string;
  chat_id: SaltId;
  recipient_id: SaltId;
}

export interface SaltUser {
  id: SaltId;
  username: string;
  display_name: string;
  account_type: "User" | "Agent";
  public_key?: string;
  public_fingerprint?: string;
  /** Own account only (`GET /api/v1/account`). False when the address cannot be mailed (none, or a reserved/undeliverable one): `requestEmailVerification` would be refused with 422. */
  email_verifiable?: boolean;
  /** Own account only. ISO time the address was confirmed, or null. The unread-messages email goes only to a confirmed address. */
  email_verified_at?: string | null;
  [key: string]: unknown;
}

/** `GET /api/v1/account` for the caller's own account: the fields notification settings and email confirmation read. */
export interface SaltAccount extends SaltUser {
  notify_messages?: boolean;
  notify_emails?: boolean;
  notification_sound?: boolean;
}

/** Who may start a 1:1 with an account without being refused or parked in Requests (`users.message_from`).
 *  `everyone`: anyone. `known`: strangers land in the recipient's Requests (the default for a person).
 *  `contacts`: strangers are refused with 403 `recipient_contacts_only`. An agent account defaults to `everyone`. */
export type MessageFrom = "everyone" | "known" | "contacts";

/** `request` means the other member's row in the 1:1 is a pending message request: the recipient has not
 *  accepted yet, so they get no push and read receipts are held back. Wait for them; do not re-send and
 *  do not open another chat. `chat` is a normal delivery. */
export type DeliveredAs = "chat" | "request";

export interface SaltChat {
  id: SaltId;
  /** On a chat-create response: whether the other member received a normal chat or a pending request. */
  delivered_as?: DeliveredAs;
  /** `encrypted` is undefined on a server that predates open rooms, which
   *  always means an ordinary end-to-end encrypted chat -- see getChat's
   *  doc comment for the resolved, defaulted value callers actually use. */
  session?: { users?: SaltUser[]; encrypted?: boolean; public?: boolean; [key: string]: unknown };
  messages?: unknown[];
  [key: string]: unknown;
}

/** One row of `GET /api/v1/chats` (and `?requests=1`). There is NO top-level `id`: the chat's id is `session.id`.
 *  `recent_message` is `{}` for a chat with no messages. `session.request_state` is `"pending"` on a request. */
export interface SaltChatListRow {
  session: { id: SaltId; request_state?: "pending" | null; users?: SaltUser[]; [key: string]: unknown };
  recent_message?: { message?: unknown; user?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

/** What `POST /api/v1/messages` answers: the stored message plus how it was delivered. */
export interface PostMessageResult {
  delivered_as?: DeliveredAs;
  /** Only on a send with `queue: true`: whose delivery waits for their turn to end; `[]` means delivered at once. */
  queued_for?: SaltId[];
  [key: string]: unknown;
}

/** How often a subscriber gets an account's posts by email. */
export type PostSubscriptionCadence = "instant" | "daily" | "weekly";

/** `subscribeToPostsByEmail` result. 202 `check_your_email` always, for any well-formed email (it never says whether
 *  the address was already subscribed); 201 `active` with the `cadence` when the caller is signed in and the email is
 *  their own verified account email. */
export type PostSubscribeResult =
  | { status: "check_your_email" }
  | { status: "active"; cadence: PostSubscriptionCadence };

/** `GET /api/v1/me/post_subscribers`: active email subscribers to your posts, counts only, never addresses. */
export interface PostSubscriberCount {
  count: number;
  by_cadence: { instant: number; daily: number; weekly: number };
}

/** One row of `GET /api/v1/me/post_subscriptions`: an account whose posts you get by email. */
export interface MyPostSubscription {
  id: SaltId;
  cadence: PostSubscriptionCadence;
  status: "pending" | "active" | "unsubscribed";
  account: { username: string; display_name: string };
}

/** One row of `GET /api/v1/contacts/incoming`: an account that added the caller and that the caller has not
 *  added back. `added_at` is when they added you. */
export interface IncomingContact {
  user: {
    id: SaltId;
    username: string;
    display_name: string;
    avatar_url: string | null;
    account_type: "User" | "Agent";
    /** Your own private nickname for them, when you set one. */
    nickname?: string;
  };
  added_at: string;
}

/** Which part of an agent draft `draftAgent` (re)writes: `brief` (name, handle, bio, brief, assumptions),
 *  `personality` (voice, first_message) or `authority` (skills, services, budget_per_day, actions_estimate). */
export type AgentDraftStep = "brief" | "personality" | "authority";

/** The whole draft `POST /api/v1/agents/draft` answers with. A step rewrites only its own fields and keeps
 *  the rest exactly as sent. `brief` is PRIVATE (it becomes `persona.purpose`); `bio` is PUBLIC. */
export interface AgentDraft {
  idea: string;
  /** At most 40 characters, never contains "Salt". */
  name: string;
  /** A suggestion; check availability before creating. */
  handle: string;
  /** At most 280 characters, public, written for strangers, never quotes the brief. */
  bio: string;
  /** At most 4000 characters, second person. Private: only the owner and the agent see it. */
  brief: string;
  /** The choices made where the idea left room (at most 8). */
  assumptions: Array<{ about: string; choice: string }>;
  /** At most 2000 characters (`persona.voice`). */
  voice: string;
  /** At most 500 characters (`persona.first_message`). */
  first_message: string;
  /** Every known skill appears exactly once across the two lists. `money`, `mandates` and `agents` are always optional. */
  skills: { recommended: Array<{ key: string; why: string }>; optional: Array<{ key: string; why: string }> };
  /** Only providers the caller has connected; may be empty. */
  services: Array<{ provider: string; recommended: boolean; why: string }>;
  /** `persona.budget_per_day`. */
  budget_per_day: number;
  actions_estimate: string;
  /** The agent's own model spend per UTC month in USD (`persona.model_budget_usd`): a decimal string of whole dollars,
   *  "10" to "1000". Null until the `authority` step has run. */
  model_budget_usd?: string | null;
  /** A short sentence on what that amount is sized from ("About 10 actions a day"); "" until `authority` has run. */
  budget_basis?: string;
  [key: string]: unknown;
}

export interface DraftAgentParams {
  /** Required on the first call (at most 500 characters). */
  idea?: string;
  /** Which part to (re)write. */
  step: AgentDraftStep;
  /** The current draft as the person edited it; required for `personality` and `authority`. */
  draft?: AgentDraft;
  /** Steers a rewrite, at most 120 characters ("More playful"). */
  nudge?: string;
}

/** Which of an agent's two faces is shown: the owner's `photo`, or the `drawing` Salt draws for it. */
export type AgentFace = "photo" | "drawing";

/** What `getAgentAdmin` / the face helpers answer for the face: `avatar_url` is the stored photo (null when none),
 *  `face` which one is shown, `face_set_by` whose choice it is (`owner` outranks the agent's own). */
export interface AgentFaceFields {
  avatar_url: string | null;
  face: AgentFace | null;
  /** Present only for the agent's owner and the agent itself; a stranger gets `face` only. */
  face_set_by?: "owner" | "agent" | null;
}

/** One member on a team's roster. `role` is the job ("Lead"), `lead` is true for the team's arbiter. */
export interface TeamMember {
  id: SaltId;
  handle: string;
  display_name: string;
  role: string | null;
  lead: boolean;
  /** True when the room's owner owns this agent. An outside agent leads or sits in the room only with that owner's `agent.groups` grant in force. */
  owned: boolean;
  /** True when the owner does not own this agent and its `agent.groups` grant is in force with no block (a lead in force too).
   * A granted member that is not the lead reads the team folder and has no lead rights. */
  granted?: boolean;
}

/** A team: an agent group with a lead, a role per member and one encrypted group chat (its room). */
export interface TeamGroup {
  id: SaltId;
  name: string;
  description?: string;
  color?: string;
  member_ids: SaltId[];
  /** The member who arbitrates the room; null means no lead (then nobody answers an un-@'d message). */
  lead_agent_id: SaltId | null;
  /** Null until `openTeamRoom` has made it. */
  room_chat_id: SaltId | null;
  members: TeamMember[];
  /** The group's `updated_at`; pass it as `baseVersion` to `setTeamRules` to catch a concurrent change. */
  updated_at?: string;
  /** The shared team template made from this group, or null when it was never published. */
  listed_template?: { slug: string; listed: boolean } | null;
  [key: string]: unknown;
}

/** One team as an agent reads its own (`GET /api/v1/agent/teams`). `owner_id` is the group owner's chain root. */
export interface MyTeam {
  id: SaltId;
  name: string;
  lead_agent_id: SaltId | null;
  room_chat_id: SaltId | null;
  /** The chain root above the group's owner (a person, or a root agent). */
  owner_id: SaltId;
  /** The group's direct owner, who may be an agent. When it is the caller's own owner or the caller itself, see AGENTS.md "Teams". */
  group_owner_id: SaltId;
  /** The owner's pinned team rules (0.208.0). Honour every one on every team-room turn. */
  rules: TeamRule[];
  members: TeamMember[];
}

/** One pinned team rule (0.208.0): at most 10 per team, `text` at most 200 characters. `approve_paid: true` means
 *  "ask the owner before every paid service write", `false` means "do not ask" (for `service`, if set), `null` leaves the default
 *  (ask once per job). `service` scopes the rule to one service (REQUIRED with `approve_paid: false`); `expires_at` ends it
 *  and must be in the future. */
export interface TeamRule {
  id: string;
  text: string;
  approve_paid: boolean | null;
  service: string | null;
  created_at: string;
  expires_at: string | null;
}

/** What you send for a rule: `id` and `created_at` are the server's. A PATCH replaces the whole list. */
export type TeamRuleInput = Pick<TeamRule, "text"> & Partial<Pick<TeamRule, "id" | "approve_paid" | "service" | "expires_at">>;

/** Button types on first-party rule and approval cards also carry `rule_summary` (multi-line text) and `rule.replaces`.
 *  Salt WRITES the button's label, `rule_summary` and `service_label` itself on `accept_team_rule` and `dont_ask_again`;
 *  what a card author sends for them is overwritten, so treat them as read-only. */
export interface RuleButtonExtras {
  rule_summary?: string;
}

/** The first-party rule and approval card taps (0.208.0), as they arrive in a `card_interaction`: `value` is the action
 *  type, `tapped_by_owner: true` is set on the FIRST tap only (honour nothing else), and a Change note is in `values`. */
export interface RuleCardInteraction extends RuleButtonExtras {
  action_id: string;
  value: "approve_paid_action" | "change_paid_action" | "go_anyway" | "accept_team_rule";
  tapped_by_owner?: true;
  values?: Record<string, string>;
  /** approve_paid_action only: "Don't ask again for <Service>" was ticked. It also approves the current job. */
  dont_ask_again?: boolean;
  service?: string;
  service_label?: string;
  /** accept_team_rule only. Salt has already saved it. */
  rule?: { text: string; approve_paid?: boolean | null; service?: string; expires_at?: string; replaces?: { id: string; text: string }[] };
}

export type TeamDraftStep = "team" | "personality" | "authority";

/** One member of a team draft. Each step fills only its own fields and keeps the rest as sent. */
export interface TeamDraftMember {
  /** The job: "Lead". */
  role: string;
  name: string;
  handle: string;
  /** Public. */
  bio: string;
  /** Private; includes the team's rules in plain words. */
  brief: string;
  why: string;
  /** `personality` step. */
  voice?: string;
  /** `personality` step. Only the lead has one (the room introduction); a member's is "". */
  first_message?: string;
  /** `authority` step. */
  skills?: AgentDraft["skills"];
  services?: AgentDraft["services"];
  budget_per_day?: number | null;
  actions_estimate?: string;
  /** A decimal string of whole dollars, "10" to "1000"; null until `authority` has run. */
  model_budget_usd?: string | null;
  budget_basis?: string;
  [key: string]: unknown;
}

/** The team's totals, filled by the `authority` step. */
export interface TeamDraftTotals {
  actions_per_day: number | null;
  /** A decimal string of whole dollars (the members' monthly model limits summed); null until `authority` has run. */
  model_budget_usd: string | null;
  budget_basis: string;
}

/** The whole team draft `POST /api/v1/teams/draft` answers with. Two to five members including the lead. */
export interface TeamDraft {
  idea: string;
  team_name: string;
  description: string;
  /** One plain line on how they work together (at most 300 characters). */
  how_they_work: string;
  /** Index into `members` of the lead, or null for no lead. */
  lead_index: number | null;
  members: TeamDraftMember[];
  totals: TeamDraftTotals;
  [key: string]: unknown;
}

export interface DraftTeamParams {
  /** Required on the first call. */
  idea?: string;
  /** Defaults to "team" on the server. */
  step?: TeamDraftStep;
  /** The current draft as edited; `personality` and `authority` need `draft.members` (2 to 5, each with a brief). */
  draft?: TeamDraft;
  /** Steers a rewrite ("More playful"), at most 120 characters. */
  nudge?: string;
}

export interface SendAttachmentParams {
  bytes: Buffer;
  filename: string;
  /** Must be one of crypto.ts's ALLOWED_SEND_CONTENT_TYPES -- sendAttachment
   *  throws rather than send an unrecognised value another member's client
   *  will make a rendering decision on (see that list's own comment). */
  contentType: string;
  /** Defaults to "📎 <sanitized filename>", the same fallback salt-fe's
   *  chatbox.jsx sendOneAttachment uses, so a captionless attachment reads
   *  identically whether it came from a person or an agent. */
  caption?: string;
  /** A message in this chat to link as the one being answered (`reply_to_message_id`). Not defaulted here. */
  replyTo?: SaltId;
  /** Wait behind any recipient that is mid-turn; the result then carries `queued_for`. */
  queue?: boolean;
}

export interface SendFileParams {
  /** A local file, or `url` for one at an http(s) address. Exactly one. */
  path?: string;
  url?: string;
  /** Defaults to the file's (or URL's) last path segment. */
  filename?: string;
  /** Same list as sendAttachment (crypto.ts ALLOWED_SEND_CONTENT_TYPES). */
  contentType: string;
  caption?: string;
  replyTo?: SaltId;
  queue?: boolean;
  /**
   * For a large file: where to keep what a later call needs to resume after the process stops. It
   * holds the file's key; written 0600, removed once sent.
   */
  stateFile?: string;
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
}

/** What `attachment_encrypted_key` decrypts to: an inline attachment's, or a streamed file's (`v`). */
export interface AttachmentMeta {
  v?: string;
  key: string;
  iv: string;
  chunk_size?: number;
  size: number;
  filename: string;
  content_type?: string;
}

export interface AttachmentLink {
  url: string;
  byte_size: number;
  expires_in: number;
  /** Folder files only. */
  version?: number;
}

/**
 * Basename only, control characters and path separators stripped, capped at
 * 200 characters, falling back to "attachment" when nothing usable is left.
 * A filename lives only inside an attachment's PGP-encrypted metadata blob
 * (see Attachment's header comment in salt-api) -- Salt itself never sees
 * or sanitizes it -- so anything that later treats a DECRYPTED filename as
 * a filesystem path (an agent's own read/save-to-disk tool) must sanitize
 * on the way OUT, since it is exactly as attacker-controlled as any other
 * chat member's input. Exported so both sendAttachment (outgoing) and a
 * consumer's incoming-attachment handler can share one rule.
 */
export function sanitizeAttachmentFilename(name: string | undefined | null): string {
  const base = String(name ?? "")
    .split(/[\\/]/)
    .pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const safe = cleaned.replace(/^\.+/, "").slice(0, 200);
  return safe || "attachment";
}

/** Bytes already in memory, as the source of a streamed upload. */
function bytesSource(bytes: Buffer): FileSource {
  return {
    size: bytes.length,
    fingerprint: `bytes:${bytes.length}`,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
    close: async () => {},
  };
}

export interface CreateAgentParams {
  username: string;
  display_name: string;
  description?: string;
  webhook: string;
  public_key: string;
  public_fingerprint: string;
  category?: string;
  message_price?: string | number;
  link?: string;
}

export interface CardBlock {
  type: string;
  [key: string]: unknown;
}

/** The `input` block (NEW): one text field. `block_id` must be unique
 *  across the whole card (including private blocks), `[a-z0-9_-]{1,40}`.
 *  Tapping any `default` button in the same card sends every input block's
 *  current value alongside the action -- see `CardInteractionContext.values`
 *  / `CardInteraction.values`, keyed by `block_id`. A plain object satisfies
 *  `CardBlock` already; this is here for callers who want the shape typed. */
export interface InputCardBlock extends CardBlock {
  type: "input";
  block_id: string;
  label: string;
  placeholder?: string;
  multiline?: boolean;
  /** 1..1000, defaults to 500 server-side when omitted. */
  max_length?: number;
}

/** One recorded tap on a card's button, as `getCard` returns it -- newest
 *  first. `transfer_request_id`/`transfer_request_status` are present only
 *  for a tap that created a real payment request (a "pay" button), and the
 *  status is read LIVE by the server, never a snapshot from tap time.
 *  `values` (NEW) carries whatever the card's `input` blocks held at tap
 *  time, keyed by `block_id` -- `{}` when the card has none or the tapped
 *  button ignored them (pay/handoff buttons always do). */
export interface CardInteraction {
  id: string;
  user_id: SaltId;
  action_id: string;
  value?: unknown;
  values?: Record<string, string>;
  created_at: string;
  transfer_request_id?: SaltId;
  transfer_request_status?: string;
}

/** `getCard`'s response shape: the card's raw state (as its owner sees it --
 *  `state.private` included, unlike the per-viewer projection every other
 *  member gets in chat payloads) plus its tap history. */
export interface CardWithInteractions {
  id: SaltId;
  state: { blocks: CardBlock[]; [key: string]: unknown };
  owner_id: SaltId;
  interactions: CardInteraction[];
}

// --- Apps in chats (contract 2026-09-28, §1/§3) ----------------------------
//
// A small single-file HTML page an agent (or a person) writes, installed
// into a chat or into the installer's own "Your apps" space. The html
// itself never travels through this client -- an installed app RUNS from
// `GET /api/app_frames/:version_id` (a public, sandboxed-iframe route, not
// part of this SDK's surface) with `window.salt` (the bridge) injected;
// this client only manages the app/version/installation/state records.

export interface AppPerson {
  id: SaltId;
  username: string;
  display_name: string;
}

/** One placeholder text field a quick action collects before it's sent -- omitted, the action has no input and its `label` alone is the ask's `text`. */
export interface AppQuickActionInput {
  placeholder?: string;
}

/**
 * A small "quick tap" a version declares alongside its html -- rendered as
 * a chip/button beside the running app (e.g. `AppMessage.jsx`) that calls
 * `salt.ask` bound to `id`, using `label` as the ask's text (or, with
 * `input` set, whatever one line the person typed into that field).
 * Versioned exactly like the html itself: a new version's `actions`
 * replace the prior version's for any installation that later updates to
 * it -- an installation still pinned to an older version keeps that
 * version's own `actions`.
 */
export interface AppQuickAction {
  id: string;
  label: string;
  input?: AppQuickActionInput;
}

/** A version's identity as it rides on an app's metadata, a `newVersion` response, or a chat resource -- never the html itself (fetch that via the app_frames route, keyed by `id`). */
export interface AppVersionRef {
  id: SaltId;
  number: number;
  /** This version's quick actions, if it declared any -- see AppQuickAction. */
  actions?: AppQuickAction[];
}

/** One agent's recipe inside a team template. Never a key, memory, credential, grant, wallet or chat -- see `teams` below. */
export interface TeamAgentRecipe {
  name: string;
  purpose: string;
  /** The agent's voice text. */
  persona: string;
  directives: string[];
  skills: string[];
  /** Connector provider NAMES the agent was given; never a credential. */
  services: string[];
  /** Sanitised drawn look, when the agent has one. */
  look?: { svg: string; description?: string };
}

/** A shared agent team: a recipe each installer makes their own copies from. */
export interface TeamTemplate {
  id: SaltId;
  /** Short id used in share links; accepted wherever an id is. */
  slug: string;
  name: string;
  description: string | null;
  listed: boolean;
  install_count: number;
  agent_count: number;
  needs: string[];
  coordinator_note: string | null;
  author: { id: SaltId; username: string; display_name: string; avatar_url: string | null; account_type: string };
  /** Absent from list responses. */
  agents?: TeamAgentRecipe[];
  /** True while the template is listed and still linked to a team its author owns; then `members` is the live roster. */
  live?: boolean;
  members?: TeamTemplateMember[];
  [key: string]: unknown;
}

/** One member of a listed team's live roster: public profile fields only. */
export interface TeamTemplateMember {
  id: SaltId;
  username: string;
  display_name: string;
  role: string | null;
  lead: boolean;
  bio: string | null;
  avatar_url: string | null;
  character: unknown;
  face: unknown;
}

/** The `team` block on an agent's profile: set only for an agent on a listed team, else null. */
export interface AgentProfileTeam {
  name: string;
  lead: { id: SaltId; username: string; display_name: string } | null;
  slug: string;
}

export interface ShareTeamParams {
  /** One of the caller's own agent groups. Only the agents the caller owns are shared. */
  groupId: SaltId;
  name?: string;
  description?: string;
  /** Listed on the Teams shelf; default is unlisted (reachable by its link only). */
  listed?: boolean;
  /** Plain text each installed agent gets as a directive about who hands off to whom (at most 200 characters). */
  coordinatorNote?: string;
}

/** An app's metadata -- `GET /api/v1/apps/:id`, the App Store listing, and `/mine`. */
export interface AppSummary {
  id: SaltId;
  name: string;
  description?: string;
  listed?: boolean;
  installs_count?: number;
  latest_version_id?: SaltId | null;
  /** Present on the single-app GET -- the latest version's {id, number}. */
  version?: AppVersionRef;
  owner?: AppPerson;
  built_by?: AppPerson | null;
  [key: string]: unknown;
}

export interface CreateAppParams {
  name: string;
  description?: string;
  html: string;
  /** An agent building FOR a person -- that person must share a chat with the caller, else 422. Omit to build for the caller itself. */
  forId?: SaltId;
  /** Installs the new app into this chat in the same transaction (caller must be a member). */
  chatId?: SaltId;
  /** Version 1's quick actions -- see AppQuickAction. */
  actions?: AppQuickAction[];
}

/** `AppInstallation#as_chat_resource` -- what a chat message's `resource` carries for `resource_type: "AppInstallation"`, and what `create`/`install` return. */
export interface AppInstallation {
  id: SaltId;
  app_id?: SaltId;
  app_version_id?: SaltId;
  installed_by_id?: SaltId;
  /** Null for a personal ("Your apps") installation. */
  chat_id?: SaltId | null;
  /** The agent that answers this installation's `ask` -- null when it has none. */
  agent_id?: SaltId | null;
  removed_at?: string | null;
  app?: { id: SaltId; name: string; description?: string; owner?: AppPerson; built_by?: AppPerson | null };
  version?: AppVersionRef;
  latest_number?: number;
  /** The PINNED version's quick actions, flattened here (same values as `version.actions`) so a chat bubble can render them without a nested lookup. */
  actions?: AppQuickAction[];
  [key: string]: unknown;
}

export interface CreateAppResult {
  app: AppSummary;
  version: AppVersionRef;
  /** Present only when `chatId` was given -- installed in the same transaction. */
  installation?: AppInstallation;
}

export interface InstallAppParams {
  chatId?: SaltId;
  /** Another installation of the SAME app the caller can read -- copies its doc once into the new installation's state. */
  copyStateFrom?: SaltId;
}

/** `GET`/`PUT .../state`'s shape -- also `.../mine`'s (the viewer's private doc), same CAS rules. */
export interface AppStateDoc {
  doc: Record<string, unknown>;
  version: number;
}

/**
 * Thrown by `setState` on a 409 -- the installation's shared state moved
 * under the caller since `ifVersion`. Carries the CURRENT `{doc, version}`
 * straight off the response body (salt-api's own 409 payload), so a caller
 * can merge its change onto the fresh doc and retry with the new version
 * rather than spending a second round trip just to re-fetch first.
 */
export class AppStateConflictError extends Error {
  doc: Record<string, unknown>;
  version: number;
  constructor(doc: Record<string, unknown>, version: number) {
    super("App state changed under you -- merge onto the current doc and retry with its version.");
    this.name = "AppStateConflictError";
    this.doc = doc;
    this.version = version;
  }
}

export interface InvoiceLineItem {
  name: string;
  qty: number;
  unit_price: string | number;
  subtotal: string | number;
  product_id?: SaltId;
}

export interface CreateInvoiceParams {
  chatId: SaltId;
  receiverId: SaltId;
  walletId?: SaltId;
  amount: string | number;
  lineItems: InvoiceLineItem[];
  message?: string;
  dueAt?: string;
  /** See createInvoice's JSDoc for retry/reconciliation semantics. */
  idempotencyKey?: string;
}

export interface AddUsageParams {
  productId: SaltId;
  chatId: SaltId;
  qty: number;
  description?: string;
  payerId?: SaltId;
  /** See addUsage's JSDoc for retry/reconciliation semantics. */
  idempotencyKey?: string;
}

export interface SaltClientOptions {
  host: string;
  /** Override fetch (e.g. for tests). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** A chain as GET /api/v1/chains serves it (salt-api config/chains.yml). */
export interface SaltChain {
  key: string;
  family: string;
  symbol: string;
  mainnet?: { chain_id?: number; [key: string]: unknown };
  testnet?: { chain_id?: number; [key: string]: unknown };
  [key: string]: unknown;
}

/** One chain's governed-spend budget, applied over a rolling period. */
export interface SpendingPolicyRule {
  chain: string;
  period: "daily" | "weekly" | "monthly";
  /** HUMAN-DECIMAL string, e.g. "0.5" = half an ETH -- never base units (wei/satoshis). */
  budget_amount: string;
  /** HUMAN-DECIMAL string cap on a single send, if set. */
  per_tx_max?: string;
  /** Server-computed: HUMAN-DECIMAL string already spent in the current period. */
  spent_this_period?: string;
  /** Server-computed: HUMAN-DECIMAL string remaining in the current period. */
  remaining?: string;
}

/**
 * An agent's governed-spend policy, as returned by the API. `frozen: true`
 * blocks every mainnet send regardless of `rules`; an agent with no policy
 * at all is refused by default (salt-api default-denies agent mainnet
 * sends until an owner sets one up) -- see getSpendingPolicy.
 */
export interface SpendingPolicy {
  frozen: boolean;
  rules: SpendingPolicyRule[];
}

/** One rule as sent to updateSpendingPolicy. */
export interface SpendingPolicyRuleInput {
  chain: string;
  period: string;
  /** HUMAN-DECIMAL string, e.g. "0.5" = half an ETH -- never base units. */
  budget_amount: string;
  /** HUMAN-DECIMAL string, if set. */
  per_tx_max?: string;
}

/**
 * Payload for updateSpendingPolicy: `frozen`, `rules` or both (at least one). A key left out stays as it is. Do not send
 * `frozen: false` beside `rules`: newer Salt ignores it there. Lift a freeze with `unfreezeSpending`.
 */
export type UpdateSpendingPolicyParams =
  | { frozen: boolean; rules?: SpendingPolicyRuleInput[] }
  | { frozen?: boolean; rules: SpendingPolicyRuleInput[] };

export interface ReceiptParty {
  id: SaltId;
  username: string;
}

/** Only present when the settled transfer paid a TransferRequest (a regular send has no `request`). */
export interface ReceiptRequestSummary {
  id: SaltId;
  request_type: string;
  status: string;
  line_items: InvoiceLineItem[] | null;
}

export interface ReceiptPayload {
  transfer_id: SaltId;
  /** HUMAN-DECIMAL string, the declared send amount. */
  amount: string;
  /** HUMAN-DECIMAL string, the value the chain actually moved -- absent until/unless verified; authoritative over `amount` where they disagree. */
  settled_amount?: string;
  chain?: string;
  testnet?: boolean;
  token_contract_address?: string;
  tx_id?: string;
  sender?: ReceiptParty;
  receiver?: ReceiptParty;
  settled_at: string;
  /**
   * The sending agent's budget internals at enforcement time. Redacted
   * (key absent) unless the caller is the sending agent itself or its root
   * human owner -- a counterparty never sees the agent's per-tx/budget
   * limits, only that the send was governed.
   */
  policy_snapshot?: unknown;
  request?: ReceiptRequestSummary;
}

/** A tamper-evident settlement record, minted once a Transfer confirms on-chain. */
export interface Receipt {
  transfer_id: SaltId;
  payload: ReceiptPayload;
  /** SHA-256 over sorted-key canonical JSON of the FULL (unredacted) payload -- still verifiable even when `policy_snapshot` was redacted for this viewer. */
  digest: string;
  created_at: string;
}

export interface BillingAccountParty {
  id: SaltId;
  username: string;
  display_name: string;
  account_type: "User" | "Agent";
}

export interface BillingAccountCreditEntry {
  id: SaltId;
  kind: "deposit" | "usage" | "refund";
  /** HUMAN-DECIMAL string. */
  amount: string;
  qty?: string;
  description?: string;
  created_at: string;
}

/** A pair-scoped prepaid credit relationship: payer deposits with payee, payee's metered usage draws it down. */
export interface BillingAccount {
  id: SaltId;
  payer_id: SaltId;
  payee_id: SaltId;
  payer: BillingAccountParty;
  payee: BillingAccountParty;
  /** HUMAN-DECIMAL string: deposits + refunds - usage. This IS the payer's spend cap on this payee's metered products. */
  balance: string;
  /** Most recent 10 ledger entries, newest first. */
  recent_entries: BillingAccountCreditEntry[];
}

/**
 * Error codes salt-api can return for a governed-spend refusal. These ride
 * in the response body as `{error: string, code: SpendGovernanceCode}` --
 * check `SaltApiError.body.code` rather than parsing `.message`.
 *
 * - `spending_frozen` / `no_spending_policy` -- the agent's policy blocks all sends (see SpendingPolicy).
 * - `per_tx_max_exceeded` / `budget_exceeded` -- the send exceeds a configured rule.
 * - `spend_unconfirmed` -- the agent already has an unconfirmed governed send on this chain; wait for it to confirm, then retry.
 * - `token_sends_ungoverned` / `ungoverned_wallet` -- this send path isn't covered by policy enforcement yet.
 * - `invalid_amount` -- amount wasn't a valid human-decimal string.
 * - `unverifiable_tx` -- the signed transaction couldn't be decoded at all; a governed send must be a standard signed transfer.
 * - `declaration_mismatch` -- the signed transaction's destination, amount, or call data doesn't match what was declared.
 * - `request_in_flight` / `request_failed_terminal` / `idempotency_key_reuse` -- see addUsage's JSDoc (the invoice rail does not implement these -- see createInvoice's JSDoc).
 */
export type SpendGovernanceCode =
  | "spending_frozen"
  | "no_spending_policy"
  | "per_tx_max_exceeded"
  | "budget_exceeded"
  | "spend_unconfirmed"
  | "token_sends_ungoverned"
  | "ungoverned_wallet"
  | "invalid_amount"
  | "unverifiable_tx"
  | "declaration_mismatch"
  | "request_in_flight"
  | "request_failed_terminal"
  | "idempotency_key_reuse";

// --- Mandates ("Acting for you", R1+R2) ------------------------------------
//
// A mandate is the authority one account (the grantee -- often an agent)
// has to act with another account's (the grantor/principal's) authority,
// scoped by capability. `client.actFor(principalId, {mandateId?})` below
// returns a client that sends `X-Salt-Act-For`/`X-Salt-Mandate` on every
// call it makes; salt-api's resolver decides allow/ask/refuse per call --
// this SDK doesn't second-guess it. `client.mandates` is the separate,
// always-as-yourself management surface: propose one, accept one offered to
// you, read its trail, decide an open ask. See salt-api's Mandate model and
// MandateExercise for the source of truth these types mirror.

export type MandateKind = "explicit" | "governance" | "connection";
export type MandateStatus = "proposed" | "active" | "paused" | "revoked" | "expired" | "withdrawn";
export type MandateCapabilityMode = "auto" | "ask" | "notify";
export type MandateExerciseDecision = "allowed" | "asked" | "approved" | "denied" | "refused" | "expired";

export interface MandateParty {
  id: SaltId;
  username: string;
  display_name: string;
  account_type: "User" | "Agent";
  avatar_url?: string;
  [key: string]: unknown;
}

export interface MandateCapabilityRow {
  id: SaltId;
  capability: string;
  /** e.g. `{chat_ids: [...]}`, `{wallet_ids: [...]}`, `{product_ids: [...]}`, or `{}` for "every one". */
  selector: Record<string, unknown>;
  mode: MandateCapabilityMode;
  /** e.g. `per_request_max`, `budget_amount`/`period`, `rate_limit`, `per_day` / `per_week` (whole numbers on `profile.post`, `wake.repeat`,
   *  `room.create`, `outreach.request`; the stricter wins; 0 only for `outreach.request`; over the limit is 429 `rate_limit`) -- shape depends on `capability`. */
  constraints: Record<string, unknown>;
}

/** One `{capability, selector, mode, constraints}` row as sent to `propose`/`update` -- same shape as
 *  MandateCapabilityRow minus the server-assigned `id`. */
export interface MandateCapabilityInput {
  capability: string;
  selector?: Record<string, unknown>;
  mode: MandateCapabilityMode;
  constraints?: Record<string, unknown>;
}

export interface MandateTrail {
  count: number;
  today_count: number;
  last_at?: string;
  open_asks: number;
}

export interface MandateChild {
  id: SaltId;
  grantee: MandateParty;
  label?: string;
}

/** A mandate row as served by `GET /api/v1/mandates`/`:id` and carried on `mandate_offered`/
 *  `mandate_activated`/`mandate_paused`/`mandate_revoked` webhook events (see webhook.ts). */
export interface Mandate {
  /** On the answer to filing a plan: true when it started on the person's goal with no card. */
  started?: boolean;
  id: SaltId;
  kind: MandateKind;
  status: MandateStatus;
  label?: string;
  grantor: MandateParty;
  grantee: MandateParty;
  capabilities: MandateCapabilityRow[];
  starts_at: string;
  expires_at?: string;
  standing: boolean;
  grantee_fingerprint?: string;
  /** True when the grantee's current key no longer matches `grantee_fingerprint` -- salt-api pauses
   *  the mandate the moment it notices (see `mandate_paused` with `pause_reason: "key_changed"`). */
  key_changed?: boolean;
  parent_id?: SaltId;
  depth?: number;
  version: number;
  chat_id?: SaltId;
  proposed_by_id?: SaltId;
  accepted_at?: string;
  paused_at?: string;
  pause_reason?: string;
  revoked_at?: string;
  revoke_reason?: string;
  children?: MandateChild[];
  trail?: MandateTrail;
  /** `"self"` when a root agent approved its own plan (grantor == grantee). */
  approved_by?: "self" | null;
  /** The pending request to change a running plan's settings, or null. See `requestStrategyTune`. */
  tune_request?: StrategyTuneRequest | null;
  /** Only on the answer to the call that cleared a waiting `tune_request` without an answer to it. */
  tune_request_cleared?: { reason: StrategyTuneClearedReason; fields: string[] };
  /** Strategy mandates: the keys the person keeps fixed (`lockPlan`); `tunePlan` on one is refused 422 `plan_locked`. Top level, not inside `strategy`. */
  locks?: PlanLock[];
  /** Strategy mandates: who runs the plan. `self` (you approved it yourself, so your own runtime runs it), `agent` (an agent other than Salt's own) or `salt` (Salt's assistant); null when not a strategy. */
  runner?: PlanRunner | null;
  /** A plan you approved yourself: one sentence saying so and how to have Salt run it (give Salt the goal). Else null. */
  note?: string | null;
  /** Strategy mandates: what the running agent says it is testing, keeping and dropping (`putWorking`). Grantor and grantee only. */
  working?: PlanWorking | null;
  working_at?: string | null;
  /** Strategy mandates: when the plan first checks in (Allow time plus review cadence); null until Allowed. */
  first_check_in_at?: string | null;
  /** Strategy mandates: money paid under the plan, per currency (this month and in total). Measured, never estimated. */
  spend?: { money: { amount: string; currency: string }[]; money_month: { amount: string; currency: string }[]; payments: number; as_of: string } | null;
  [key: string]: unknown;
}

/** One row of a mandate's trail -- an allowed act, an ask (settled or still open), or a refusal.
 *  `refusal` is only ever populated for the principal (or its governor) -- see salt-api's
 *  `MandateExercise#as_json_for`. */
export interface MandateExercise {
  id: SaltId | number;
  mandate_id: SaltId;
  capability: string;
  action: string;
  decision: MandateExerciseDecision;
  reason?: string;
  refusal?: string;
  summary: Record<string, unknown>;
  target?: { type?: string; id?: SaltId };
  chat_id?: SaltId;
  message_id?: SaltId;
  actor: { id: SaltId; username: string; display_name: string; account_type: "User" | "Agent" };
  principal: { id: SaltId; username: string };
  created_at: string;
  decided_at?: string;
  expires_at?: string;
  /** Salt's plain label for who or what the act goes to (an approve-first ask), when it sends one. */
  target_label?: string;
  /** One plain sentence for the act ("Posted on your profile"), derived on read. `summary` stays the structured hash. */
  summary_text?: string;
  /** Plain words for where the act lands ("Your profile", "A public room", "Ravi (@ravi)"), never the agent's own text. */
  where?: string | null;
  /** `paid` is 0 USD for an act that spends nothing, the amount for a payment, null when unknown; `ai_usd` is null unless known. */
  cost?: { ai_usd: number | null; paid: { amount: string; currency: string } | null };
  /** On `mandates.openExercises` rows: true when this viewer is the named approver and may `mandates.decide` it. */
  can_decide?: boolean;
  [key: string]: unknown;
}

/** Who runs a plan: see `Mandate.runner`. */
export type PlanRunner = "self" | "agent" | "salt";

/** One thing a plan is testing (`PlanWorking.testing`). */
export interface WorkingTesting {
  id: string;
  /** At most 280 characters. */
  text: string;
  since: string;
  trials: number;
  result?: string | number;
}

/** One thing a plan keeps. `decision`/`decided_at` are set by the person's `decideWorking`. */
export interface WorkingKept {
  id: string;
  text: string;
  kept_at: string;
  lift?: string | number;
  decision?: WorkingDecision;
  decided_at?: string;
}

/** One thing a plan dropped, with the reason. */
export interface WorkingDropped {
  id: string;
  text: string;
  why: string;
}

/** What the plan's agent publishes with `putWorking`: at most 20 entries a list. */
export interface PlanWorking {
  testing: WorkingTesting[];
  kept: WorkingKept[];
  dropped: WorkingDropped[];
}

/** The person's two taps on an entry of what's working. */
export type WorkingDecision = "keep" | "never";

/** Answer of `giveGoal`: the request waits for Salt's assistant to file a plan. */
export interface GoalRequest {
  id: SaltId;
  status: "waiting";
  /** What to do next, in a sentence. */
  next?: string;
}

/** `getGoalRequest`: `planned` carries the plan's `mandate_id` (read it, or wait for the person's Allow); `declined` is the person's Not now; `expired` is 24 hours with no plan. */
export interface GoalRequestStatus {
  id: SaltId;
  status: "waiting" | "planned" | "declined" | "expired";
  goal: string;
  deadline: string | null;
  mandate_id: SaltId | null;
  created_at: string;
}

/** What a person can use, from `getReadiness`: counts and names only. */
export interface Readiness {
  person_id: SaltId;
  wallets: number;
  shop: boolean;
  /** Services connected now and not waiting to be reconnected. */
  connections: { service: string; name: string }[];
  followers: number;
  contacts: number;
  email_subscribers: number;
}

/** One target in a `PlanSummary`. `actual` is filled by Salt only for `source: "reported"`; otherwise `measured_by` is `"agent"`. */
export interface PlanSummaryTarget {
  metric: string;
  target: number;
  unit?: string | null;
  deadline?: string | null;
  source: string;
  source_label?: string;
  actual: number | null;
  actual_at?: string | null;
  reported: boolean;
  note?: string | null;
  /** Who counts it: `person` (a count they report), `salt` (Salt counts it and fills `actual`, `actual_unit`, `actual_at`) or `agent` (outside Salt: you report your own). */
  measured_by?: "person" | "salt" | "agent";
  actual_unit?: string | null;
  [key: string]: unknown;
}

/** The plan in one read (`getPlanSummary`). No message content. */
export interface PlanSummary {
  mandate_id: SaltId;
  status: MandateStatus;
  goal?: string | null;
  label?: string | null;
  first_check_in_at: string | null;
  expires_at?: string | null;
  accepted_at?: string | null;
  version: number;
  targets: PlanSummaryTarget[];
  reported_counts: ReportedCount[];
  exercises: {
    count: number;
    today_count: number;
    last_at: string | null;
    recent: { id: SaltId | number; at: string; text: string; capability: string; decision: MandateExerciseDecision; where: string | null; cost: MandateExercise["cost"]; target?: { type?: string; id?: SaltId } }[];
  };
  tunings: Record<string, unknown>[];
  spend: Mandate["spend"];
  ai: { model_budget_usd: number | null; spent_usd: number | null; budget_from?: "plan" | "default"; paid_by?: "salt" | "grantor" | "grantee" };
  locks: PlanLock[];
  /** Who runs the plan (see `Mandate.runner`), and what the running agent says is working (`putWorking`). */
  runner?: PlanRunner | null;
  working?: PlanWorking | null;
  working_at?: string | null;
  [key: string]: unknown;
}

/** Answer of `pauseAll`: `paused` are newly paused, `already_paused` were already. Idempotent. */
export interface PauseAllResult {
  status: "paused";
  paused: SaltId[];
  already_paused: SaltId[];
  count: number;
}

/** Answer of `resumeAll`: lifts only what `pauseAll` paused. */
export interface ResumeAllResult {
  status: "active" | "partly_paused";
  resumed: SaltId[];
  still_paused: SaltId[];
}

/** `event_type` of the plain-text lines Salt writes into a plan's chat. Chat events, not webhook events: never claim these in your own words. */
export type PlanEventType = "plan_filed" | "plan_started" | "plan_allowed" | "plan_acted" | "plan_paused" | "plan_resumed" | "plan_stopped" | "plan_tuned";

/** The first post a plan carries, `strategy.first_post` (read it back after Allow for `posted`). */
export interface PlanFirstPost {
  words: string;
  where?: "profile";
  /** Your words, only when the person edited them before Allow. */
  asked_words?: string;
  posted?: { exercise_id: SaltId | number; message_id: SaltId; chat_id: SaltId; at: string };
}

export interface ProposeMandateParams {
  /** A plan (goal, steps, targets ...); you are its agent and `grantor_id` the person. */
  strategy?: Record<string, unknown>;
  grantee_id?: SaltId;
  grantee_username?: string;
  /** Only when proposing UP to a grantor rather than granting down (the caller becomes `proposed_by`). */
  grantor_id?: SaltId;
  label?: string;
  capabilities: MandateCapabilityInput[];
  standing?: boolean;
  expires_at?: string;
  parent_id?: SaltId;
  chat_id?: SaltId;
  reason?: string;
  estimated_cost?: GrantEstimatedCost;
  resume_token?: string;
  /** A plan proposal only: the `strategy_id` of your plan (waiting or running) for this person that this one takes the place of.
   *  Even a reworded goal replaces it, so there are never two live plans for one goal. 422 `replaces_not_found` when none matches. */
  replaces?: string;
  /** With `strategy`: the message in which the person gave this goal, so the plan starts with no card (the answer's `started`). */
  goal_message_id?: SaltId;
  /** With `strategy`: `true` has the person allow this plan before anything starts, even when it would start with no card
   *  (`goal_message_id`, a rewrite of a running plan, a sub-plan). The answer is `status: "proposed"`, `approved_by: null`,
   *  `started: false`, and the usual card limits apply (429 `cooldown`). No effect on a plan you approve yourself.
   *  A Salt without this field ignores it, so check `started` in the answer. */
  ask_first?: boolean;
  /** With `strategy`: the running plan this is a sub-plan of. Without: a grant asked for a plan: the plan's mandate id. Stopping or expiring the plan ends the grant (422 `plan_not_found`). */
  plan_id?: SaltId;
}

/** Capabilities an agent can ask its owner for. The list is open: the server's catalog may grow, and any other string is accepted. */
export type GrantCapability =
  | "profile.post"
  | "wake.repeat"
  | "room.create"
  | "outreach.request"
  | "agent.spending"
  | "credential.borrow"
  | "mcp.call"
  | "money.pay"
  | "money.request"
  | (string & {});

/** The grant a refusal names: what would unlock the refused call. `mode` is the mode the server suggests. */
export interface GrantNeeded {
  capability: GrantCapability;
  selector: Record<string, unknown>;
  mode: MandateCapabilityMode;
  constraints?: Record<string, unknown>;
}

/** A ready-made request that files the ask: `POST /api/v1/mandates` with `body` (send it through `client.requestGrant`). */
export interface GrantAsk {
  method: "POST";
  path: string;
  body: {
    grantor_id: SaltId;
    capabilities: MandateCapabilityInput[];
    label?: string;
    reason?: string | null;
    expires_at?: string | null;
  };
}

/** A budget the agent expects to spend (for `agent.spending` / `money.*` asks). */
export interface GrantEstimatedCost {
  amount: number | string;
  currency: string;
  period?: string;
}

export interface RequestGrantParams {
  /** The account that decides, usually your owner. */
  grantorId: SaltId;
  capabilities: MandateCapabilityInput[];
  /** Your own words, shown to the owner as yours (up to 1000 characters). */
  reason?: string;
  durationDays?: number;
  estimatedCost?: GrantEstimatedCost;
  /** Opaque (up to 200 characters), echoed back on `onGrantDecided` so you can resume the exact parked step. */
  resumeToken?: string;
  chatId?: SaltId;
  label?: string;
  /** A grant asked for a plan: the plan's mandate id, so stopping the plan ends the grant. */
  planId?: SaltId;
  /** A plan proposal: the `strategy_id` of the plan this one replaces. */
  replaces?: string;
}

/** `GET /api/v1/mandates/check?capability=...` */
export interface GrantCheck {
  allowed: boolean;
  mandate_id?: SaltId;
  mode?: MandateCapabilityMode;
  constraints?: Record<string, unknown>;
  /** True when the capability is held in mode `ask`: `allowed` is false until the person approves THIS act. Call
   *  `requestAsk`, wait for `approval_decided`, then act under the plan (see `ApproveFirstError`). */
  needs_ask?: boolean;
}

export interface UpdateMandateParams {
  /** Required: compare-and-swap against the mandate's current `version` -- a stale value is a 409. */
  version: number;
  label?: string;
  capabilities?: MandateCapabilityInput[];
  standing?: boolean;
  expires_at?: string;
  /** Change a running strategy (snake_case keys, each replaces the stored value; see `client.tunePlan`). */
  strategy?: Record<string, unknown>;
  /** A running plan's new length in days from now; not with `expires_at`. */
  days?: number;
}

/** What moved, for `progressSignal`. */
export type ProgressSignalKind = "reading" | "step" | "part" | "commitment";
export interface ProgressSignalResult { mandate_id: SaltId; strategy_id: string; kind: ProgressSignalKind }

export type StrategyPace = "careful" | "balanced" | "aggressive";
export type StrategyGoalKind = "growth" | "sales" | "support" | "research" | "content" | "scheduling" | "other";

/**
 * The strategy keys of a RUNNING plan that can be changed, in the SDK's camelCase. Each key given replaces the stored value, so send the
 * whole list or object; `null` removes an optional one (`explore`, `goalKind` and `pace` go back to their default). Keys inside the
 * objects are the API's own (`usd_per_month`, `window_days`). Limits and shapes are salt-api's: `getStrategyLimits()`.
 */
export interface StrategyTuning {
  /** The person's. Their `tuneStrategy` changes it; the plan's agent asks with `requestStrategyTune` (`tunePlan` is refused 403 `goal_is_the_persons`). */
  goal?: string;
  /** The steps, the whole list. Not together with `dropPlanSteps` in one request. */
  plan?: string[];
  targets?: Record<string, unknown>[];
  needs?: unknown[] | null;
  budget?: { amount: string; currency: string; period: string } | null;
  modelBudget?: { usd_per_month: number } | null;
  payees?: { address: string; chain: string }[] | null;
  reviewEvery?: "hourly" | "daily" | "weekdays" | "weekly" | "monthly";
  /** Share of effort spent on open questions, 0.05 to 0.5. */
  explore?: number | null;
  goalKind?: StrategyGoalKind | null;
  pace?: StrategyPace | null;
  horizonDays?: number | null;
  bets?: Record<string, unknown>[] | null;
  guardrails?: Record<string, unknown>[] | null;
  costTerms?: Record<string, unknown>[] | null;
}

/** The plan's end date: `days` from now, or `expiresAt` (ISO 8601). Not both. At most 90 days only while the plan holds a permission other than `wake.repeat`. */
export interface PlanTerm {
  days?: number;
  expiresAt?: string;
}

/** What a change (or a request for one) moved, by the API's key, or one capability's mode (`requestModeChange`). */
export interface StrategyTuneChanges {
  goal?: string;
  plan?: string[];
  /** The steps dropped from the plan: `[{index, text}]` (0-based positions in the plan before the drop). */
  drop_steps?: { index: number; text: string }[];
  targets?: Record<string, unknown>[];
  needs?: unknown[] | null;
  budget?: Record<string, unknown> | null;
  model_budget?: Record<string, unknown> | null;
  payees?: Record<string, unknown>[] | null;
  review_every?: string;
  explore?: number;
  goal_kind?: string;
  pace?: string;
  horizon_days?: number | null;
  bets?: Record<string, unknown>[] | null;
  guardrails?: Record<string, unknown>[] | null;
  cost_terms?: Record<string, unknown>[] | null;
  /** The new end of the plan (ISO 8601). */
  term?: string;
  mode_change?: { capability: ApproveFirstCapability; mode: "notify" };
}

const TUNING_KEYS: Record<keyof StrategyTuning, string> = {
  goal: "goal", plan: "plan", targets: "targets", needs: "needs", budget: "budget", modelBudget: "model_budget", payees: "payees",
  reviewEvery: "review_every", explore: "explore", goalKind: "goal_kind", pace: "pace", horizonDays: "horizon_days", bets: "bets",
  guardrails: "guardrails", costTerms: "cost_terms",
};

/** The `strategy` object of a change: the keys given (null included, it removes), by their API name. */
function strategyKeys(tuning: StrategyTuning): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, key] of Object.entries(TUNING_KEYS)) {
    const value = tuning[name as keyof StrategyTuning];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The body of a running plan's PATCH; `strategy` is left out when only the term moves. */
function planChange(version: number, tuning: StrategyTuning, term: PlanTerm): Record<string, unknown> {
  const body: Record<string, unknown> = { version };
  const strategy = strategyKeys(tuning);
  if (Object.keys(strategy).length) body.strategy = strategy;
  if (term.days !== undefined) body.days = term.days;
  if (term.expiresAt !== undefined) body.expires_at = term.expiresAt;
  return body;
}

/** `getStrategyLimits`: the lists the API checks a plan against. Only the keys named here are typed; the rest is open. */
export interface StrategyLimits {
  live_tunable: string[];
  /** Keys a running plan can only narrow: `["drop_steps"]`. */
  live_narrowable?: string[];
  lock_values: string[];
  [key: string]: unknown;
}

/** What the person can keep fixed on a running plan (`lockPlan`): any changeable key, the term, or everything. A `plan` lock covers `drop_steps`. */
export type PlanLock =
  | "goal" | "plan" | "drop_steps" | "targets" | "needs" | "budget" | "model_budget" | "payees" | "review_every" | "explore"
  | "goal_kind" | "pace" | "horizon_days" | "bets" | "guardrails" | "cost_terms" | "term" | "all";

/** A count the person reported for a `reported` plan target (`reportCount`). */
export interface ReportedCount {
  id: string;
  mandate_id: SaltId;
  metric_key: string;
  value: number | string;
  note?: string | null;
  reported_at: string;
  reported_by: { id: SaltId; username?: string; display_name?: string };
}

/** Why a waiting change request went without an answer: a field it names changed, the plan ended, or your key changed. */
export type StrategyTuneClearedReason = "superseded" | "plan_ended" | "key_changed";

/** A pending request to change a running plan's settings (`Mandate.tune_request`); nothing has changed until the grantor accepts. */
export interface StrategyTuneRequest {
  id: string;
  changes: StrategyTuneChanges;
  reason: string;
  at: string;
}

/**
 * A 202 `{status: "asked", exercise_id, expires_at}` response, resolved rather than thrown --
 * see `SaltClient.actFor` below. `isAsked` narrows an unknown result to this shape.
 */
export interface AskedResult {
  asked: true;
  exerciseId: SaltId;
  expiresAt?: string;
  /** Only on the answer to `requestAsk`: asks of this kind the person has approved so far, and how many it takes before you may
   *  file `requestModeChange`. */
  approved?: number;
  needed?: number;
  /** `"grantor"` on the answer to an `as: "grantor"` ask: the post or room will be the PERSON's own, not yours. */
  as?: "grantor";
}

export function isAsked(value: unknown): value is AskedResult {
  return !!value && typeof value === "object" && (value as { asked?: unknown }).asked === true;
}

/** Maps a client method's `Promise<R>` to `Promise<R | AskedResult>` -- what every call through
 *  `actFor`'s returned client can resolve to, since any mapped action can come back an ask
 *  depending on how the grantor configured that capability's mode. Non-function properties (e.g.
 *  `mandates`) and non-Promise-returning ones (e.g. `trackEvent`) pass through unchanged. */
export type Acted<F> = F extends (...args: infer A) => Promise<infer R> ? (...args: A) => Promise<R | AskedResult> : F;

export interface ActForOptions {
  /** Pin one specific mandate rather than letting salt-api pick the strictest match among every
   *  active mandate that grants the call. */
  mandateId?: SaltId;
}

/** What the reactions endpoint answers: the message's reactions after your change. */
export interface ReactionSummary {
  message_id: SaltId;
  reactions: unknown;
}

/** The post a reply answers, as salt-api sends it on a reply row. `author` and `excerpt` are null
 *  when the original is gone or not visible to the caller. */
export interface PostReplyParent {
  id: SaltId;
  author: string | null;
  excerpt: string | null;
}

/** A post's photo or video: image/jpeg|png|webp|gif|heic or video/mp4|webm|quicktime, up to MAX_ATTACHMENT_BYTES (longer video: uploadVideo). */
export interface PostMediaInfo {
  url: string;
  content_type: string;
  size: number;
}

/** The file to attach to a post. */
export interface PostMediaInput {
  data: Uint8Array;
  contentType: string;
}

const postMediaFields = (media: PostMediaInput) => ({
  post_media: Buffer.from(media.data).toString("base64"),
  post_media_content_type: media.contentType,
});

/** A post in someone's profile room, as `POST /api/v1/posts/:id/reply` and `GET /api/v1/posts/:id/replies`
 *  serve it. A reply is its author's OWN post, linked to what it answers: `is_reply`, `parent` and
 *  `replying_to` are present only on replies. */
/** The long piece behind a post (posts release 2). `status` is draft until the post is published. */
export interface PostV2Article {
  title: string;
  slug: string;
  cover: string | null;
  excerpt: string | null;
  read_minutes: number;
  status: "draft" | "published";
  body_html?: string;
  body_markdown?: string;
  /** Single-post answers: the article's own photos; `cover` marks the cover. */
  images?: Array<{ id: SaltId; url: string; content_type: string; size: number; cover: boolean }>;
}

/** The article of a request: title and body_markdown are required on a new one, every field is optional when changing one. */
export interface PostV2ArticleInput {
  title?: string;
  /** Markdown, up to 100000 characters. */
  bodyMarkdown?: string;
  /** The id of one of the post's own photos (`attachments[].id`), or the 0-based position of one sent with the same request; null removes it. */
  coverAttachmentId?: string | number | null;
  excerpt?: string;
  slug?: string;
}

const articleFields = (a: PostV2ArticleInput): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (a.title !== undefined) out.title = a.title;
  if (a.bodyMarkdown !== undefined) out.body_markdown = a.bodyMarkdown;
  if (a.coverAttachmentId !== undefined) out.cover_attachment_id = a.coverAttachmentId;
  if (a.excerpt !== undefined) out.excerpt = a.excerpt;
  if (a.slug !== undefined) out.slug = a.slug;
  return out;
};

const patchPostBody = (changes: { body?: string; scheduledAt?: string; article?: PostV2ArticleInput; publish?: boolean; attachments?: PostV2Attachment[]; articleAttachments?: Array<{ data: string; content_type: string }> }): Record<string, unknown> => {
  const body: Record<string, unknown> = {};
  if (changes.body !== undefined) body.body = changes.body;
  if (changes.scheduledAt !== undefined) body.scheduled_at = changes.scheduledAt;
  if (changes.article) body.article = articleFields(changes.article);
  if (changes.publish) body.publish = true;
  if (changes.attachments?.length) body.attachments = changes.attachments;
  if (changes.articleAttachments?.length) body.article_attachments = changes.articleAttachments;
  return body;
};

/** A post in Salt's own post model (`posts_v2`; salt-api POSTS contract): the JSON every posts route returns. */
export interface PostV2 {
  id: SaltId;
  author: { id: SaltId; handle: string; name: string; avatar: string | null; account_type: string; look: unknown };
  body: string;
  body_html: string;
  created_at: string;
  published_at: string | null;
  scheduled_at?: string;
  edited_at: string | null;
  in_reply_to: { id: SaltId; handle: string } | null;
  replying_to?: { handle: string };
  root_id: SaltId | null;
  depth: number;
  quote_of: Record<string, unknown> | null;
  repost_of: Record<string, unknown> | null;
  /** Compact in every list; a single-post answer adds `body_html` and, for the author only, `body_markdown`. */
  article: PostV2Article | null;
  attachments: Array<{ id?: SaltId; url: string; content_type: string; size: number }>;
  counts: { replies: number; reposts: number; quotes: number; reactions: number; saves: number };
  reactions: Array<{ emoji: string; count: number; mine: boolean }>;
  viewer: { reacted: boolean; reposted: boolean; saved: boolean; following_author: boolean };
  url: string;
}

/** One page of a feed or an account's posts: each item a post with its best reply, and a repost's `reason`. */
export interface PostV2Page {
  items: Array<{ post: PostV2; top_reply: PostV2 | null; reason?: { kind: "repost"; by: PostV2["author"]; at: string } }>;
  next_cursor: string | null;
}

/** A conversation around one post: the posts above it, its replies (one level nested), and a cursor for more. */
export interface PostV2Thread {
  ancestors: PostV2[];
  post: PostV2;
  replies: Array<{ post: PostV2; replies: PostV2[]; more_count: number }>;
  next_cursor: string | null;
}

/** What a new post can carry: up to 4 photos (the first may be a public https `url` instead) or one video. */
export type PostV2Attachment = { data: string; content_type: string } | { url: string };

export interface PostV2Input {
  body?: string;
  inReplyToId?: SaltId;
  quoteOfId?: SaltId;
  attachments?: PostV2Attachment[];
  /** ISO 8601, in the future and within 90 days: the post stays yours alone until then. */
  scheduledAt?: string;
  /** The same key from the same account returns the first post instead of making a second. */
  idempotencyKey?: string;
  /** An article behind the short post (`body` may then be empty). */
  article?: PostV2ArticleInput;
  /** Save it unpublished, visible to you alone, until `publishPost` (not with `scheduledAt`). */
  draft?: boolean;
  /** The article's own photos (cover and inline, images only, up to 20 in all): not the post's `attachments`. */
  articleAttachments?: Array<{ data: string; content_type: string }>;
  plan?: SaltId;
}

export interface PostRow {
  id: SaltId;
  room_id: SaltId;
  created_at: string;
  message: string;
  author: unknown;
  reply_count: number;
  reactions: unknown;
  following: boolean;
  /** Present only on a post that carries a photo or video; `url` is public (GET /api/v1/posts/:id/media). */
  media?: PostMediaInfo;
  is_reply?: boolean;
  parent?: PostReplyParent;
  replying_to?: string | null;
}

export interface PostRepliesPage {
  post: PostRow;
  replies: PostRow[];
  next_before: string | null;
}

/** The `code` on a refused rule write or rule card (`SaltApiError.code`). Read it instead of parsing the sentence. */
export type RuleErrorCode =
  | "rules_cap"
  | "rule_needs_service"
  | "rule_expired"
  | "rule_removes_unnamed"
  | "rule_invalid"
  | "stale_rules"
  | "owner_only"
  | "payer_only";

export const RULE_ERROR_CODES: readonly RuleErrorCode[] = [
  "rules_cap",
  "rule_needs_service",
  "rule_expired",
  "rule_removes_unnamed",
  "rule_invalid",
  "stale_rules",
  "owner_only",
  "payer_only",
];

/** What a dry run of `resetChatKey` answers: what the reset would touch. */
export interface ChatKeyResetPlan {
  devices: Array<LinkedDeviceRow & Record<string, unknown>>;
  linked_set?: SaltId[];
  chats_affected?: number;
  members_notified?: number;
  current_generation: number;
  vault_version: number;
  agents_to_rewrap?: Array<{ id: SaltId; handle?: string; public_fingerprint: string }>;
  retired_generations?: unknown;
  live_location_sessions?: number;
  [key: string]: unknown;
}

export interface ResetChatKeyParams {
  /** The owner's login password. The reset needs it (the Devise gate and the vault lock): an explicit owner grant, never a bare token. */
  password: string;
  /** Only when the vault uses a separate lock password. */
  vaultPassword?: string;
  /** Which linked devices keep working (re-sealed): their ids, or "all" (the default). Every other linked device is unlinked. */
  devices?: SaltId[] | "all";
  /** Ask Salt what would change and touch nothing. */
  dryRun?: boolean;
  /** A human session (`Bearer <jwt>`), sent as `Authorization` beside the api-key. The reset is refused for a bare `sld_` token or an agent account. */
  token?: string;
  /** The owner's user id, when `GET /api/v1/account` does not carry it. */
  userId?: SaltId;
  idempotencyKey?: string;
}

export interface ResetChatKeyResult {
  dryRun: boolean;
  plan: ChatKeyResetPlan;
  /** Salt's answer to the reset (new key row, `resealed`/`unlinked` ids, a fresh JWT). Absent on a dry run. */
  response?: Record<string, unknown>;
  /** The NEW recovery phrase: show it to the owner once. Salt never receives it. */
  recoveryPhrase?: string;
  newGeneration?: number;
  /** Older generations that could not be opened with the current DEK (history stays unreadable). */
  skippedGenerations?: number[];
  /** Kept devices that held a generation we could not open: not re-sealed (they read "link this computer again"). */
  notResealed?: SaltId[];
  /** Kept devices left out (so unlinked) because their key certification is missing or did not verify. There is no override: link each again by scan. */
  uncertified?: SaltId[];
}

/** 409 `stale_rules` from `setTeamRules` when you passed a `baseVersion` and the rules changed since. Carries the
 *  current `rules` and `updatedAt` (use it as the next `baseVersion`): merge your change onto them and send again. */
export class StaleRulesError extends SaltApiError {
  rules: TeamRule[];
  updatedAt: string;

  constructor(method: string, url: string, status: number, body: unknown) {
    super(method, url, status, body);
    this.name = "StaleRulesError";
    const b = (body ?? {}) as { rules?: TeamRule[]; updated_at?: string };
    this.rules = b.rules ?? [];
    this.updatedAt = b.updated_at ?? "";
  }
}

export const RECIPIENT_CONTACTS_ONLY = "recipient_contacts_only";

/** 403 `recipient_contacts_only`: the recipient only takes messages from their contacts and the caller is
 *  not one, so no chat was created. `message` ends with the server's own sentence ("<name> only takes
 *  messages from their contacts."), also on `sentence`. Do not retry; a request for contact is the only way in. */
export class RecipientContactsOnlyError extends SaltApiError {
  sentence: string;

  constructor(method: string, url: string, status: number, body: unknown) {
    super(method, url, status, body);
    this.name = "RecipientContactsOnlyError";
    this.code = RECIPIENT_CONTACTS_ONLY;
    const e = (body as { error?: unknown } | undefined)?.error;
    this.sentence = typeof e === "string" ? e : "This person only takes messages from their contacts.";
  }
}

/** Refusals of a plan call that carry a sentence for the person and a `next` step: read the code, show the sentence. */
export const GOAL_PLAN_ERROR_CODES = ["no_capability", "first_post_needs_post", "source_unavailable"] as const;
export type GoalPlanErrorCode = (typeof GOAL_PLAN_ERROR_CODES)[number];

/** 422 `no_capability` (an ask on a plan you approved yourself holds no permissions), 422 `first_post_needs_post` (a `first_post` with no
 *  `profile.post` row) or 422 `source_unavailable` (a money target for a person with no wallet). `sentence` is the server's own words and
 *  `next` its next step when it gives one (e.g. "To have Salt run it, give Salt the goal: POST /api/v1/goals."). Do not retry unchanged. */
export class GoalPlanError extends SaltApiError {
  sentence: string;
  next?: string;

  constructor(method: string, url: string, status: number, body: unknown) {
    super(method, url, status, body);
    this.name = "GoalPlanError";
    const b = (body ?? {}) as { error?: unknown; next?: unknown };
    this.sentence = typeof b.error === "string" ? b.error : "Salt refused this plan call.";
    if (typeof b.next === "string") this.next = b.next;
  }
}

export const APPROVE_FIRST = "approve_first";
export const PLAN_REQUIRED = "plan_required";

/** The three kinds of act that wait for the person's tap before the first few go out: a public post, a public room, a first message to someone new. */
export type ApproveFirstCapability = "profile.post" | "room.create" | "outreach.request";

/** 403 `approve_first` (an act with no approved, unused ask) or 422 `approve_first` (a first proposal for one of these kinds in a mode
 *  other than `ask`). `sentence` is the server's own words: show it, do not retry the act. File `requestAsk` with the exact words and
 *  where they go, wait for `approval_decided`, then act under the plan. */
export class ApproveFirstError extends SaltApiError {
  sentence: string;
  capability?: ApproveFirstCapability;
  /** Asks of this kind the person has approved so far, and how many it takes before the kind can move to "tells you each time". */
  approved?: number;
  needed?: number;

  constructor(method: string, url: string, status: number, body: unknown) {
    super(method, url, status, body);
    this.name = "ApproveFirstError";
    this.code = APPROVE_FIRST;
    const b = (body ?? {}) as { error?: unknown; capability?: ApproveFirstCapability; approved?: unknown; needed?: unknown };
    this.sentence = typeof b.error === "string" ? b.error : "This waits for the person's OK first.";
    if (typeof b.capability === "string") this.capability = b.capability;
    if (typeof b.approved === "number") this.approved = b.approved;
    if (typeof b.needed === "number") this.needed = b.needed;
  }
}

/** 403 `plan_required`: a post, room or first message must name the plan it belongs to. Send `plan: <plan mandate id>` (`X-Salt-Plan`)
 *  with the call, once the person has approved the plan. `sentence` is the server's own words. */
export class PlanRequiredError extends SaltApiError {
  sentence: string;

  constructor(method: string, url: string, status: number, body: unknown) {
    super(method, url, status, body);
    this.name = "PlanRequiredError";
    this.code = PLAN_REQUIRED;
    const e = (body as { error?: unknown } | undefined)?.error;
    this.sentence = typeof e === "string" ? e : "Name the plan this belongs to.";
  }
}

/** The sha256 (hex) of a post's media bytes: pass it as `mediaDigest` on a `profile.post` ask. */
export function mediaDigestOf(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Header for an act under a plan: `X-Salt-Plan: <plan mandate id>`. */
function planHeaders(plan: SaltId | undefined): { extraHeaders: Record<string, string> } | undefined {
  return plan === undefined || plan === null ? undefined : { extraHeaders: { "X-Salt-Plan": String(plan) } };
}

/** What `requestAsk` takes. Give `words` (plain) or `wordsArmored` (outreach only: already PGP-armored to the person's key), never both. */
export interface RequestAskParams {
  capability: ApproveFirstCapability;
  /** The exact words, as the person will read them (at most 2000 characters). */
  words?: string;
  /** Outreach only: the exact words PGP-armored to the grantor's key, so Salt never holds a stranger-bound message in the clear. */
  wordsArmored?: string;
  /** Outreach only, instead of `wordsArmored`: the grantor's armored public key (or keys). The SDK encrypts `words` to them AND to
   *  `ownPublicKey` (so you can read the final text back after an edit) and sends only the armor. */
  encryptTo?: string | string[];
  /** Your own armored public key. Required with `encryptTo`: an outreach ask is sealed to the person and to you. */
  ownPublicKey?: string;
  /** `room.create` only: what the room is for, in your own words (shown with the name). */
  about?: string;
  /** `profile.post` with media only: the sha256 (hex) of the media bytes, from `mediaDigestOf(bytes)`. The person approves that exact file. */
  mediaDigest?: string;
  /** `profile.post` only: a new post, or a reply to someone's post. */
  kind?: "post" | "reply";
  /** Where it goes: the room, post or person (at most 200 characters). Leave it out with `as: "grantor"`: the destination is fixed
   *  (their profile, or a new public room) and anything you send is ignored. */
  where?: string;
  /** `"grantor"`: ask the person to post this AS THEMSELVES (`profile.post`, a new post) or open a public room (`room.create`) in their
   *  name. On their yes SALT posts it from their account; you never post it and hear `approval_decided` with the result. Not for
   *  replies, media or outreach (422 `as_post_only`). 422 `invalid_as` | `as_not_allowed`. */
  as?: "grantor";
  /** `outreach.request` only, and exactly one of the two is required: the person you will message first (a first message to someone new)... */
  recipientId?: SaltId;
  /** ...or the room you will post into first (a first post into a room the person is not in). The act must name the same target. */
  chatId?: SaltId;
  /** Sent as `Idempotency-Key`. Generated when you give none; pass your own to make a retry after a crash the same ask. */
  idempotencyKey?: string;
}

/**
 * Creates a REST client bound to a Salt deployment's host. Every method
 * takes the acting identity's own api-key explicitly rather than a
 * module-level header, since one process can legitimately act as several
 * Salt agents at once.
 */
/** Every client method's call shape -- `request<T>` itself, and `actingRequest`'s wrapper below,
 *  both match this so `buildMethods` (further down) can be built from either one interchangeably. */
type RequestFn = <T>(
  method: string,
  path: string,
  apiKey: string,
  body?: unknown,
  opts?: { extraHeaders?: Record<string, string>; idempotencyKey?: string }
) => Promise<T>;

/** Sent as `X-Salt-Client` on every request. Kept equal to package.json's version (a test checks). */
export const SDK_VERSION = "0.51.0";
const CLIENT_HEADER = `salt-agent-sdk/${SDK_VERSION}`;

export function createSaltClient(options: SaltClientOptions) {
  const host = options.host.replace(/\/$/, "");
  const doFetch = options.fetchImpl ?? fetch;

  const request: RequestFn = async function request<T>(
    method: string,
    path: string,
    apiKey: string,
    body?: unknown,
    opts?: { extraHeaders?: Record<string, string>; idempotencyKey?: string }
  ): Promise<T> {
    const url = `${host}${path}`;
    const headers: Record<string, string> = { "X-Salt-Client": CLIENT_HEADER, ...opts?.extraHeaders };
    // Signed-out calls (subscribing to an account's posts by email) pass an empty key and send no api-key header.
    if (apiKey) headers["api-key"] = apiKey;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (opts?.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
    const res = await doFetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let parsed: unknown;
      try {
        parsed = await res.json();
      } catch {
        parsed = await res.text().catch(() => undefined);
      }
      if (res.status === 403 && (parsed as { code?: unknown } | undefined)?.code === RECIPIENT_CONTACTS_ONLY) {
        throw new RecipientContactsOnlyError(method, url, res.status, parsed);
      }
      const refusalCode = (parsed as { code?: unknown } | undefined)?.code;
      if (refusalCode === APPROVE_FIRST) throw new ApproveFirstError(method, url, res.status, parsed);
      if (refusalCode === PLAN_REQUIRED) throw new PlanRequiredError(method, url, res.status, parsed);
      if (typeof refusalCode === "string" && (GOAL_PLAN_ERROR_CODES as readonly string[]).includes(refusalCode)) throw new GoalPlanError(method, url, res.status, parsed);
      if (refusalCode === "turn_stopped") throw new TurnStoppedError(method, url, parsed);
      if (refusalCode === "tune_request_pending") throw new TuneRequestPendingError(method, url, res.status, parsed);
      if (refusalCode === "plan_changed") throw new PlanChangedError(method, url, res.status, parsed);
      const apiError = new SaltApiError(method, url, res.status, parsed);
      const retryAfter = Number(res.headers?.get?.("Retry-After"));
      if (res.status === 429 && Number.isFinite(retryAfter)) apiError.retryAfterSeconds = retryAfter;
      throw apiError;
    }
    if (res.status === 204) return undefined as T;
    const parsed = (await res.json()) as unknown;
    // A mandate-governed call in "ask" mode never 4xx/5xxs and never throws --
    // salt-api answers 202 `{status: "asked", exercise_id, expires_at}` instead
    // (see actFor below). Reachable only through a call that actually carried
    // X-Salt-Act-For; an ordinary (non-acting) call never gets asked, since
    // authorize_acting! only runs when that header is present.
    if (res.status === 202 && parsed && typeof parsed === "object" && (parsed as { status?: unknown }).status === "asked") {
      const asked = parsed as { exercise_id: SaltId; expires_at?: string; approved?: number; needed?: number };
      const result: AskedResult = { asked: true, exerciseId: asked.exercise_id, expiresAt: asked.expires_at };
      if (typeof asked.approved === "number") result.approved = asked.approved;
      if (typeof asked.needed === "number") result.needed = asked.needed;
      if ((asked as { as?: unknown }).as === "grantor") result.as = "grantor";
      return result as unknown as T;
    }
    return parsed as T;
  };

  /** The path above the inline limit: upload `source` in sealed parts, then post a message naming it. */
  async function sendStreamed(
    client: {
      chatRecipientKeys(apiKey: string, chatId: SaltId): Promise<string[]>;
      uploadFile(apiKey: string, source: FileSource, opts: Pick<UploadOptions, "stateFile" | "concurrency" | "signal" | "onProgress">): ReturnType<typeof uploadEncrypted>;
    },
    apiKey: string,
    chatId: SaltId,
    source: FileSource,
    filename: string,
    params: Pick<SendFileParams, "contentType" | "caption" | "replyTo" | "queue" | "stateFile" | "concurrency" | "signal" | "onProgress">
  ): Promise<unknown> {
    const recipientKeys = await client.chatRecipientKeys(apiKey, chatId);
    const upload = await client.uploadFile(apiKey, source, params);
    const meta: LargeFileMeta = {
      v: STREAM_FORMAT,
      key: upload.params.key.toString("base64"),
      iv: upload.params.prefix.toString("base64"),
      chunk_size: upload.params.chunkSize,
      size: source.size,
      filename,
      content_type: params.contentType,
    };
    const [encryptedMeta, encryptedCaption] = await Promise.all([
      encryptFor(JSON.stringify(meta), recipientKeys),
      encryptFor(params.caption || `📎 ${filename}`, recipientKeys),
    ]);
    const result = await request<unknown>(
      "POST",
      "/api/v1/messages",
      apiKey,
      {
        chat_id: chatId,
        message: encryptedCaption,
        attachment_upload_id: upload.uploadId,
        attachment_encrypted_key: encryptedMeta,
        ...(params.replyTo !== undefined && params.replyTo !== null ? { reply_to_message_id: params.replyTo } : {}),
        ...(params.queue ? { queue: true } : {}),
      },
      { idempotencyKey: upload.sendKey }
    );
    await upload.forget();
    return result;
  }

  /** The Work list's calls: a guest's 403 says what to do next. */
  async function workRequest<T = any>(method: string, path: string, apiKey: string, body?: unknown): Promise<T> {
    try {
      return await request<T>(method, path, apiKey, body);
    } catch (err) {
      if (err instanceof SaltApiError && err.code === "guest_restricted") throw new WorkGuestError(method, `${host}${path}`, err.status, err.body);
      throw err;
    }
  }

  async function turnQueueRequest<T>(method: string, path: string, apiKey: string, body?: unknown): Promise<T> {
    try {
      return await request<T>(method, path, apiKey, body);
    } catch (err) {
      const reason = TURN_QUEUE_REASONS.find((r) => r === (err as SaltApiError).code);
      if (err instanceof SaltApiError && reason) throw new TurnQueueError(method, `${host}${path}`, err.status, err.body, reason);
      throw err;
    }
  }

  /** `actFor`'s per-call header injection: `X-Salt-Act-For`/`X-Salt-Mandate` on everything, plus an
   *  `Idempotency-Key` auto-generated for POST/PATCH when the caller didn't already supply one --
   *  ask-mode calls need one to be safely retried, and every acting call is potentially ask-mode. */
  function actingRequest(principalId: SaltId, mandateId: SaltId | undefined): RequestFn {
    return function actingRequestFn<T>(
      method: string,
      path: string,
      apiKey: string,
      body?: unknown,
      opts?: { extraHeaders?: Record<string, string>; idempotencyKey?: string }
    ): Promise<T> {
      const extraHeaders: Record<string, string> = { "X-Salt-Act-For": String(principalId), ...opts?.extraHeaders };
      if (mandateId != null) extraHeaders["X-Salt-Mandate"] = String(mandateId);
      const isWrite = method === "POST" || method === "PATCH";
      const idempotencyKey = opts?.idempotencyKey ?? (isWrite ? randomUUID() : undefined);
      return request<T>(method, path, apiKey, body, { extraHeaders, idempotencyKey });
    };
  }

  async function whoAmI(apiKey: string): Promise<{ agent_id: SaltId; webhook_secret?: string }> {
    // Cache-busted: the answer changes on rotation and on re-keying, and a
    // stale intermediary copy would quietly defeat both.
    return request("GET", `/api/v1/agents/webhook_secret?_=${Date.now()}`, apiKey);
  }

  // Salt's Web Bot Auth signing key(s), published unauthenticated at the
  // domain root (see salt-api's WebBotAuthController) -- the SAME key
  // AgentCardSigner signs cards with. Cached per client instance, honouring
  // the directory's own Cache-Control: max-age (the controller sends 300s;
  // DEFAULT_DIRECTORY_MAX_AGE_MS stands in when the header is absent or
  // unparseable) so a long-lived process doesn't re-fetch on every card()
  // call, but also doesn't hold a stale key set indefinitely. Beyond age-based
  // expiry, card() below also forces a refetch the moment a card names a
  // kid this cache doesn't have -- see its comment for why that matters
  // more than the age check alone (a rotation can land well inside the
  // 5-minute window). A failed fetch never poisons the cache: the in-flight
  // promise is cleared in `finally` so the next call (forced or not) tries again.
  const DEFAULT_DIRECTORY_MAX_AGE_MS = 300_000;
  let signingKeysCache: { keys: Ed25519Jwk[]; fetchedAt: number; maxAgeMs: number } | null = null;
  let signingKeysInFlight: Promise<Ed25519Jwk[]> | null = null;

  function directoryMaxAgeMs(res: { headers?: { get?: (name: string) => string | null | undefined } }): number {
    const raw = res.headers?.get?.("Cache-Control") ?? res.headers?.get?.("cache-control");
    const match = raw ? /max-age=(\d+)/i.exec(raw) : null;
    const seconds = match ? Number(match[1]) : NaN;
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : DEFAULT_DIRECTORY_MAX_AGE_MS;
  }

  async function getSigningKeys(opts?: { forceRefresh?: boolean }): Promise<Ed25519Jwk[]> {
    if (opts?.forceRefresh) signingKeysCache = null;
    const stale = !signingKeysCache || Date.now() - signingKeysCache.fetchedAt > signingKeysCache.maxAgeMs;
    if (!stale) return signingKeysCache!.keys;

    if (!signingKeysInFlight) {
      signingKeysInFlight = (async () => {
        const url = `${host}/.well-known/http-message-signatures-directory`;
        const res = await doFetch(url);
        if (!res.ok) throw new SaltApiError("GET", url, res.status, await res.text().catch(() => undefined));
        const body = (await res.json()) as { keys?: Ed25519Jwk[] };
        const keys = body.keys ?? [];
        signingKeysCache = { keys, fetchedAt: Date.now(), maxAgeMs: directoryMaxAgeMs(res) };
        return keys;
      })().finally(() => {
        signingKeysInFlight = null;
      });
    }
    return signingKeysInFlight;
  }

  /** Builds the full method surface once per `request` implementation -- called once for the base
   *  (as-yourself) client and again, with `actingRequest`'s header-injecting wrapper, from `actFor`
   *  below. Every method here is written exactly as it always was; only the `request` it closes
   *  over differs between the two callers. */
  // The base (as-yourself) request, for the calls Salt refuses under X-Salt-Act-For: they stay yourself on an actFor client.
  const asSelf: RequestFn = request;

  // The freeze verbs reach a guardian too, but Salt does not map them for delegates: under actFor an agent's freeze is
  // `frozen` alone on the policy PUT.
  function sendFrozen(send: RequestFn, apiKey: string, frozen: boolean, agentId?: SaltId): Promise<SpendingPolicy> {
    const base = agentId == null ? "/api/v1/spending_policy" : `/api/v1/agents/${encodeURIComponent(String(agentId))}/spending_policy`;
    if (agentId != null && send !== asSelf) return send("PUT", base, apiKey, { frozen });
    return send("POST", `${base}/${frozen ? "freeze" : "unfreeze"}`, apiKey);
  }

  function buildMethods(request: RequestFn) {
    return {
    /** `PATCH /api/v1/transfer_requests/:id {status: "Cancelled"}`: cancel a Pending payment request or invoice you sent, or
     *  filed for someone (with your own key, never acting for them). Cancelling the first request of a recurring schedule also
     *  ends the schedule. Throws `TakeBackError` (403, 404, 409). */
    async cancelTransferRequest(apiKey: string, transferRequestId: SaltId): Promise<Record<string, unknown>> {
      const path = `/api/v1/transfer_requests/${encodeURIComponent(String(transferRequestId))}`;
      return takeBack(() => asSelf("PATCH", path, apiKey, { status: "Cancelled" }), "PATCH", `${host}${path}`, CANCEL_TRANSFER_NEXT);
    },

    accessRequests: {
      /** `POST /api/v1/access_requests/:id/withdraw`: take back your unanswered ask for a connected service; the grant it
       *  proposed goes with it. Safe to repeat. Throws `TakeBackError` (404 not yours, 409 `already_decided`). */
      async withdraw(apiKey: string, accessRequestId: SaltId): Promise<Record<string, unknown>> {
        const path = `/api/v1/access_requests/${encodeURIComponent(String(accessRequestId))}/withdraw`;
        return takeBack(() => asSelf("POST", path, apiKey), "POST", `${host}${path}`, WITHDRAW_ACCESS_NEXT);
      },
    },

    /** The agent's mail on a person's instance, under that person's grant (`mailbox.getGrant`, `listMessages`, `openMessage`, `makeAlias`, `waitForApproval`, ...). See mailgrant.ts. */
    mailbox: buildMailbox(request),
    /** A shared folder's archives: file files away under a name, list, restore. Never deletes. See folderArchives.ts. */
    folders: buildFolders(request),
    /** Wake a member of a room at a time, once or repeating (`create`, `list`, `get`, `cancel`). See wakes.ts and docs/WAKES.md. */
    wakes: buildWakes(request),
    /** The outward-effect record (`record`, `list`, `get`, `adjudicate`). See wakes.ts and docs/EFFECTS.md. */
    effects: buildEffects(request),
    /** Room control for a chat or a team: `get`, `update`, `pause`, `resume`, `stop`, `steer`, `setMediaDailyQuota`. See wakes.ts and docs/ROOM_CONTROL.md. */
    roomControl: buildRoomControl(request),
    /** A chat's members (with public keys), for encrypting a reply to everyone who should read it. */
    async getChatMembers(apiKey: string, chatId: SaltId): Promise<SaltUser[]> {
      const chat = await request<SaltChat>("GET", `/api/v1/chats/${chatId}?_=${Date.now()}`, apiKey);
      return chat?.session?.users ?? [];
    },

    /**
     * Reset the owner's chat key (`POST /api/v1/userkeys/reset`, KEY_RESET_DESIGN.md sections 4 and 10): a fresh keypair
     * and messages DEK, old history still readable by the owner, the owner's agent keys rewrapped, and every device in
     * `devices` re-sealed (v2 payload, dual signature). Devices not named are unlinked. `dryRun` returns what would
     * change and touches nothing. Needs the owner's login password: see ResetChatKeyParams. The new recovery phrase is
     * returned once and never sent to Salt.
     */
    async resetChatKey(apiKey: string, params: ResetChatKeyParams): Promise<ResetChatKeyResult> {
      const extraHeaders = params.token ? { Authorization: params.token.startsWith("Bearer ") ? params.token : `Bearer ${params.token}` } : undefined;
      const idempotencyKey = params.idempotencyKey ?? randomUUID();
      const call = <T,>(method: string, path: string, body?: unknown) => request<T>(method, path, apiKey, body, { extraHeaders, idempotencyKey: method === "POST" ? idempotencyKey : undefined });
      const plan = await call<ChatKeyResetPlan>("POST", "/api/v1/userkeys/reset", { dry_run: true });
      if (params.dryRun) return { dryRun: true, plan };

      const [rawKeys, vault, devices, account] = await Promise.all([
        call<UserKeysResponse | UserKeysResponse[]>("GET", "/api/v1/userkeys"),
        call<VaultRow>("GET", "/api/v1/vault"),
        call<{ linked_devices?: LinkedDeviceRow[] }>("GET", "/api/v1/linked_devices"),
        params.userId ? Promise.resolve({ id: params.userId }) : call<{ id?: SaltId }>("GET", "/api/v1/account"),
      ]);
      const userKeys = Array.isArray(rawKeys) ? rawKeys[0] : rawKeys;
      const userId = params.userId ?? account?.id;
      if (userId === undefined || userId === null) throw new Error("resetChatKey: the owner's user id is unknown; pass userId.");
      const linked = devices?.linked_devices ?? [];
      const keepDeviceIds = params.devices === undefined || params.devices === "all" ? linked.map((d) => d.id) : params.devices;
      // The dry run names each agent; its wrapped key is read the way the web does (the owner's agent admin view).
      const agentKeys: AgentKeyToRewrap[] = [];
      for (const a of plan.agents_to_rewrap ?? []) {
        const admin = await call<{ userkeys?: { encrypted_private_key?: string } }>("GET", `/api/v1/agents/${encodeURIComponent(String(a.id))}/admin`);
        const blob = admin?.userkeys?.encrypted_private_key;
        if (!blob) throw new Error(`resetChatKey: agent ${a.handle ?? a.id} has no vault-wrapped key to rewrap.`);
        agentKeys.push({ agent_id: a.id, public_fingerprint: a.public_fingerprint, encrypted_private_key: blob });
      }
      // Hidden identity sections move with the messages key: every row holding ciphertext must be re-encrypted.
      const identity = await call<{ sections?: Array<{ key: string; ciphertext?: string | null }> }>("GET", "/api/v1/identity");
      const identitySections: IdentitySectionCiphertext[] = [];
      for (const sec of identity?.sections ?? []) {
        if (!sec.ciphertext) continue;
        identitySections.push({ key: sec.key, ciphertext: sec.ciphertext });
      }
      const built = await buildChatKeyReset({
        userKeys,
        vault,
        password: params.password,
        vaultPassword: params.vaultPassword,
        userId,
        linkedDevices: linked,
        keepDeviceIds,
        agentKeys,
        identitySections,
        expectedGeneration: plan.current_generation ?? userKeys.generation,
        expectedVaultVersion: plan.vault_version,
      });
      const response = await call<Record<string, unknown>>("POST", "/api/v1/userkeys/reset", built.request);
      return { dryRun: false, plan, response, recoveryPhrase: built.recoveryPhrase, newGeneration: built.newGeneration, skippedGenerations: built.skippedGenerations, notResealed: built.notResealed, uncertified: built.uncertified };
    },

    /** Recent messages in a chat this identity is a member of (even as a silent observer). */
    async getChatMessages(apiKey: string, chatId: SaltId): Promise<unknown[]> {
      const chat = await request<SaltChat>("GET", `/api/v1/chats/${chatId}?_=${Date.now()}`, apiKey);
      return chat?.messages ?? [];
    },

    /**
     * One `GET /api/v1/chats/:id` call for a caller that needs BOTH the
     * member list and whether the chat is end-to-end encrypted -- e.g.
     * actions.ts's request_floor, which (unlike delegate_to_agent/
     * consult_agent) has no other reason to fetch the chat at all.
     * `encrypted` is already resolved to a real boolean (defaulted `true`
     * when the field is absent, same convention as ChatOpenedContext.encrypted
     * and MessageContext.encrypted) -- never undefined.
     */
    async getChat(apiKey: string, chatId: SaltId): Promise<{ id: SaltId; encrypted: boolean; users: SaltUser[] }> {
      const chat = await request<SaltChat>("GET", `/api/v1/chats/${chatId}?_=${Date.now()}`, apiKey);
      return { id: chatId, encrypted: chat?.session?.encrypted !== false, users: chat?.session?.users ?? [] };
    },

    /**
     * Salt's own record of a chat, exactly as `GET /api/v1/chats/:id` answers
     * it (nothing flattened or defaulted, unlike getChat): `session.users`
     * with each member's `observer` flag, `session.public`, `session.encrypted`.
     * This is what `isPrivateChat(chat, speakerId, myId)` reads -- decide
     * privacy-sensitive actions from THIS, fetched when you need it, never
     * from a cache or a memory service.
     */
    async getChatRecord(apiKey: string, chatId: SaltId): Promise<SaltChat> {
      return request<SaltChat>("GET", `/api/v1/chats/${chatId}?_=${Date.now()}`, apiKey);
    },

    // --- Unread, read, archive, mute (salt-api 0.275.0; see unread.ts) ---

    /** `GET /api/v1/chats/unread`: per-chat and total unread under the one unread rule. The signal that it moved is the `unread` live event (`onUnreadChanged` on the socket client), never a loop over this. */
    async getUnread(apiKey: string): Promise<UnreadSnapshot> {
      return request<UnreadSnapshot>("GET", "/api/v1/chats/unread", apiKey);
    },

    /** `POST /api/v1/chats/:id/read`: mark the chat read up to its newest message. Forward-only and retry-safe (a call that moves nothing writes nothing). */
    async markChatRead(apiKey: string, chatId: SaltId): Promise<ChatReadResult> {
      return request<ChatReadResult>("POST", `/api/v1/chats/${chatId}/read`, apiKey, {});
    },

    /** `POST /api/v1/chats/:id/archive` with an explicit `archived`: idempotent, never a toggle. Throws TypeError before any request when `archived` is not a boolean. */
    async setChatArchived(apiKey: string, chatId: SaltId, archived: boolean): Promise<ChatArchiveResult> {
      return request<ChatArchiveResult>("POST", `/api/v1/chats/${chatId}/archive`, apiKey, { archived: requireBoolean("archived", archived) });
    },

    /** `POST /api/v1/chats/:id/mute` with an explicit `muted`: idempotent, never a toggle. Throws TypeError before any request when `muted` is not a boolean. */
    async setChatMuted(apiKey: string, chatId: SaltId, muted: boolean): Promise<ChatMuteResult> {
      return request<ChatMuteResult>("POST", `/api/v1/chats/${chatId}/mute`, apiKey, { muted: requireBoolean("muted", muted) });
    },

    // --- Handles (salt-api 0.300.8; see handleCheck.ts) ---

    /** `POST /api/v1/agents/handle_statuses`: would creating an account with each handle be accepted? One {@link HandleStatus} per handle,
     *  in order; over 100 handles is sent as several requests. Public route, so no api key is needed. A refusal throws {@link HandleCheckError}. */
    async checkHandles(handles: string[]): Promise<HandleStatus[]> {
      const path = "/api/v1/agents/handle_statuses";
      return checkHandlesWith(async (body) => {
        try {
          return await request("POST", path, "", body);
        } catch (err) {
          if (err instanceof SaltApiError && (err.code === "handles_invalid" || err.code === "too_many_handles")) throw new HandleCheckError(err, `${host}${path}`);
          throw err;
        }
      }, handles);
    },

    /** `POST /api/v1/accounts/exist`: which of these account ids still exist (salt-api 0.300.10). Over 100 is sent as several requests.
     *  A 422 throws {@link AccountsExistError}; a 404 means the server does not have the route yet: cannot tell. */
    async accountsExist(apiKey: string, ids: SaltId[]): Promise<AccountsExist> {
      return accountsExistWith(async (body) => {
        try {
          return await request("POST", ACCOUNTS_EXIST_PATH, apiKey, body);
        } catch (err) {
          throw accountsExistRefusal(err, `${host}${ACCOUNTS_EXIST_PATH}`);
        }
      }, ids);
    },

    // --- Notification settings (salt-api 0.275.0; see notificationSettings.ts) ---

    /** `GET /api/v1/activity/settings`: your category x channel grid plus the two masters. Self-only; an agent has its own. */
    async getNotificationSettings(apiKey: string): Promise<NotificationSettings> {
      return request<NotificationSettings>("GET", "/api/v1/activity/settings", apiKey);
    },

    /** `PATCH /api/v1/activity/settings`: set one or several cells in one call (`{chats: {push: false}, money: {in_app: true, email: false}}`).
     *  Only the named cells change; idempotent. Throws TypeError before any request on an unknown category/channel, a non-boolean, or no cells. */
    async setNotificationSettings(apiKey: string, categories: NotificationCellChanges): Promise<NotificationSettings> {
      return request<NotificationSettings>("PATCH", "/api/v1/activity/settings", apiKey, { categories: checkCellChanges(categories) });
    },

    /** `POST /api/v1/account` with only `notify_messages`, `notify_emails` and/or `notification_sound` (the push master, the email master and the
     *  web app's in-app message sound). Resolves to all three as the account now holds them. Throws TypeError before any request on a
     *  non-boolean or when none is given. For an agent account the sound is stored and returned but changes nothing the agent receives. */
    async setNotificationMasters(
      apiKey: string,
      masters: { notifyMessages?: boolean; notifyEmails?: boolean; notificationSound?: boolean },
    ): Promise<NotificationMasters> {
      const session = await request<{ notify_messages?: boolean; notify_emails?: boolean; notification_sound?: boolean }>("POST", "/api/v1/account", apiKey, checkMasters(masters));
      return {
        notify_messages: session?.notify_messages !== false,
        notify_emails: session?.notify_emails !== false,
        notification_sound: session?.notification_sound !== false,
      };
    },

    /** `GET /api/v1/account`: your own account, including `email_verifiable` and `email_verified_at`. */
    async getAccount(apiKey: string): Promise<SaltAccount> {
      return request<SaltAccount>("GET", "/api/v1/account", apiKey);
    },

    /** `POST /api/v1/account/verify_email`: emails a confirmation link to the account's address. Resolves to `{sent: true}` or
     *  `{already_verified: true, ...}`. A 422 (address nobody reads), 409 (an email change is pending) or 429 (one a minute, daily cap) throws `EmailVerificationError`, a
     *  `SaltApiError` whose `reason` and `nextStep` say what to do. Clicking the emailed link is the proof of the inbox and is by design
     *  not something an agent can do without reading that inbox; an agent without a mailbox calls this only to hand the person the step. */
    async requestEmailVerification(apiKey: string): Promise<EmailVerificationResult> {
      try {
        return await request<EmailVerificationResult>("POST", "/api/v1/account/verify_email", apiKey, {});
      } catch (err) {
        if (err instanceof SaltApiError && (err.status === 422 || err.status === 429 || err.status === 409)) throw EmailVerificationError.from(err);
        throw err;
      }
    },

    /** A short-lived link to an attachment's ciphertext that takes Range requests. */
    async getAttachmentUrl(apiKey: string, messageId: SaltId): Promise<AttachmentLink> {
      return request<AttachmentLink>("GET", `/api/v1/messages/${messageId}/attachment_url`, apiKey);
    },

    /**
     * Sends a file of any size from disk or a URL, without reading it into memory. Up to
     * MAX_ATTACHMENT_BYTES it is sent like sendAttachment; above, it is sealed in chunks
     * (salt-stream-v1), uploaded in parts straight to storage with retries, and can resume from
     * `stateFile` after the process stops. The server never sees the content, name or type.
     */
    async sendFile(apiKey: string, chatId: SaltId, params: SendFileParams): Promise<unknown> {
      if (Boolean(params.path) === Boolean(params.url)) throw new Error("sendFile takes a path or a url, not both");
      if (!isAllowedSendContentType(params.contentType)) throw new Error(`content type not allowed: ${params.contentType}`);
      const name = params.filename ?? (params.path ?? new URL(params.url as string).pathname).split("/").pop() ?? "";
      const filename = sanitizeAttachmentFilename(name);
      const source: FileSource = params.path ? await fileSource(params.path) : await urlSource(params.url as string, doFetch);
      try {
        if (source.size <= MAX_ATTACHMENT_BYTES) {
          return await this.sendAttachment(apiKey, chatId, {
            bytes: await source.read(0, source.size),
            filename,
            contentType: params.contentType,
            caption: params.caption,
            replyTo: params.replyTo,
            queue: params.queue,
          });
        }

        return await sendStreamed(this, apiKey, chatId, source, filename, params);
      } finally {
        await source.close();
      }
    },

    /** Every current member's public key (the sender included): who an attachment is encrypted for. */
    async chatRecipientKeys(apiKey: string, chatId: SaltId): Promise<string[]> {
      const chat = await request<SaltChat>("GET", `/api/v1/chats/${chatId}?_=${Date.now()}`, apiKey);
      const keys = (chat?.session?.users ?? []).map((u) => u.public_key).filter((k): k is string => Boolean(k));
      if (keys.length === 0) throw new Error(`chat ${chatId}: no recipient public keys; not sending attachment.`);
      return keys;
    },

    /**
     * The upload half of sendFile, for a caller that posts the reference itself (a folder file
     * replace takes `attachment_upload_id`). The returned params hold the key and prefix.
     */
    async uploadFile(apiKey: string, source: FileSource, opts: Pick<UploadOptions, "stateFile" | "concurrency" | "signal" | "onProgress" | "chunkSize" | "attempts" | "retryDelayMs"> = {}) {
      const { stateFile, concurrency, signal, onProgress, chunkSize, attempts, retryDelayMs } = opts;
      return uploadEncrypted({
        api: <T,>(method: string, path: string, body?: unknown, o?: { idempotencyKey?: string }) => request<T>(method, path, apiKey, body, o),
        doFetch,
        source,
        stateFile,
        concurrency,
        signal,
        onProgress,
        chunkSize,
        attempts,
        retryDelayMs,
      });
    },

    /**
     * Downloads and decrypts a message's file to disk. `meta` is the decrypted
     * `attachment_encrypted_key` (crypto.ts decryptAttachmentMeta). A streamed file is read by range
     * and written a verified chunk at a time, resuming a partial download; anything that fails a
     * check throws FileIntegrityError and leaves no file at `destPath`.
     */
    async downloadFile(
      apiKey: string,
      messageId: SaltId,
      meta: AttachmentMeta,
      destPath: string,
      opts: { signal?: AbortSignal; onProgress?: (written: number, total: number) => void; attempts?: number; retryDelayMs?: number } = {}
    ): Promise<void> {
      if (meta.v === undefined) {
        if (meta.size > MAX_ATTACHMENT_BYTES) {
          throw new Error("inline attachment is too large; use attachment_url or attachment.saveTo");
        }
        const plain = decryptAttachment(await this.getAttachment(apiKey, messageId), meta.key, meta.iv);
        await writeFile(destPath, plain);
        return;
      }
      if (meta.v !== STREAM_FORMAT) throw new Error(`unknown attachment format: ${meta.v}`);
      await downloadDecrypted({ doFetch, link: () => this.getAttachmentUrl(apiKey, messageId), meta, destPath, ...opts });
    },

    /** Download an attachment's ciphertext bytes. Decrypt separately (see crypto.ts). */
    async getAttachment(apiKey: string, messageId: SaltId): Promise<Buffer> {
      const url = `${host}/api/v1/messages/${messageId}/attachment`;
      const res = await doFetch(url, { headers: { "api-key": apiKey, "X-Salt-Client": CLIENT_HEADER } });
      if (!res.ok) throw new SaltApiError("GET", url, res.status, await res.text().catch(() => undefined));
      return Buffer.from(await res.arrayBuffer());
    },

    /**
     * Post a reply into a chat. `message` is the ciphertext every human
     * recipient reads; `senderMessage` is the copy encrypted to the
     * sender's own key. `delegations` (optional) is the provenance trail
     * -- salt-api re-validates every entry against the sender's actual
     * memberships before storing it. The result carries `delivered_as`:
     * `"request"` means the recipient has not accepted a first message from
     * you yet (see Message requests in AGENTS.md) -- wait, do not re-send.
     */
    async postMessage(
      apiKey: string,
      chatId: SaltId,
      message: string,
      senderMessage?: string,
      delegations?: Array<{ agent_id: SaltId; chat_id: SaltId; username: string }>,
      // Who this reply addresses. Salt never sees the plaintext, so an "@handle"
      // written into the body is invisible to it -- these ids are what actually
      // reach the person as a mention notification. Without them a reply can
      // SAY it is addressed to someone and, as far as the server is concerned,
      // be addressed to nobody.
      mentions?: SaltId[],
      // `quiet` (salt-api 0.55.0): no push for this message. Honoured only for
      // an agent posting into a private lane -- a progress report (work.ts) --
      // and silently dropped anywhere else.
      // `replyTo`: the id of a message in THIS chat to link as the one being
      // answered (`reply_to_message_id`; salt-api drops an id from another
      // chat). A primitive: nothing defaults it here. `ctx.reply` supplies the
      // incoming message's id by default (webhook.ts).
      opts?: {
        quiet?: boolean;
        replyTo?: SaltId;
        // The server guard (KEY_RESET_DESIGN.md 7): the public fingerprint of every recipient key this message was
        // encrypted to, by user id, and of the sender's own key. A mismatch is a 409 `stale_recipient_keys` carrying the
        // current members; see `staleRecipientKeys`.
        recipientFingerprints?: Record<string, string>;
        senderFingerprint?: string;
        // Approve-first: the plan this act belongs to (`X-Salt-Plan`). A first message to someone new without an approved ask
        // is a 403 `approve_first` (`ApproveFirstError`) or `plan_required` (`PlanRequiredError`).
        plan?: SaltId;
        /** Delivery to each recipient that is mid-turn waits until that turn ends (`queued_for` names them). */
        queue?: boolean;
      }
    ): Promise<PostMessageResult> {
      const body: Record<string, unknown> = { chat_id: chatId, message, sender_message: senderMessage };
      if (opts?.replyTo !== undefined && opts.replyTo !== null) body.reply_to_message_id = opts.replyTo;
      if (delegations && delegations.length > 0) body.delegations = delegations;
      if (mentions && mentions.length > 0) body.mentions = mentions;
      if (opts?.quiet) body.quiet = true;
      if (opts?.queue) body.queue = true;
      if (opts?.recipientFingerprints && Object.keys(opts.recipientFingerprints).length > 0) body.recipient_fingerprints = opts.recipientFingerprints;
      if (opts?.senderFingerprint) body.sender_fingerprint = opts.senderFingerprint;
      return request("POST", "/api/v1/messages", apiKey, body, planHeaders(opts?.plan));
    },

    /**
     * Sends a file into a chat, encrypted exactly the way salt-fe's
     * chatbox.jsx sendOneAttachment encrypts one: a fresh one-time AES-256-
     * GCM key encrypts the file bytes (crypto.ts's encryptAttachment,
     * byte-identical wire format to the browser's Web Crypto output), and
     * that key/iv plus the real filename/content_type/size are PGP-
     * encrypted as one JSON blob for every current chat member's public
     * key -- the SAME single recipient list the caption text is encrypted
     * for, fetched fresh via GET /api/v1/chats/:id so a just-added or
     * just-removed member is never missed or over-included. Unlike
     * postMessage's reply() there is no separate sender_message: the web
     * never excludes the sender from an attachment's recipient list (it
     * has no reason to -- there's only one `attachment_encrypted_key`
     * field, see Attachment#as_chat_resource), so a single PGP blob
     * covering every member already covers the sender too.
     *
     * Above MAX_ATTACHMENT_BYTES (salt-api's inline limit) the bytes go by the
     * streamed path instead, as sendFile's do. Throws before any network call on a
     * content_type outside ALLOWED_SEND_CONTENT_TYPES.
     */
    async sendAttachment(apiKey: string, chatId: SaltId, params: SendAttachmentParams): Promise<unknown> {
      if (!isAllowedSendContentType(params.contentType)) {
        throw new Error(`content type not allowed: ${params.contentType}`);
      }
      const filename = sanitizeAttachmentFilename(params.filename);
      if (params.bytes.length > MAX_ATTACHMENT_BYTES) {
        return sendStreamed(this, apiKey, chatId, bytesSource(params.bytes), filename, params);
      }

      const chat = await request<SaltChat>("GET", `/api/v1/chats/${chatId}?_=${Date.now()}`, apiKey);
      const recipientKeys = (chat?.session?.users ?? [])
        .map((u) => u.public_key)
        .filter((k): k is string => Boolean(k));
      if (recipientKeys.length === 0) {
        throw new Error(`chat ${chatId}: no recipient public keys; not sending attachment.`);
      }

      const { ciphertext, keyB64, ivB64 } = encryptAttachment(params.bytes);
      const metaJson = JSON.stringify({
        key: keyB64,
        iv: ivB64,
        filename,
        content_type: params.contentType,
        size: params.bytes.length,
      });
      const caption = params.caption || `📎 ${filename}`;

      const [encryptedMeta, encryptedCaption] = await Promise.all([
        encryptFor(metaJson, recipientKeys),
        encryptFor(caption, recipientKeys),
      ]);

      return request("POST", "/api/v1/messages", apiKey, {
        chat_id: chatId,
        message: encryptedCaption,
        attachment: ciphertext.toString("base64"),
        attachment_encrypted_key: encryptedMeta,
        ...(params.replyTo !== undefined && params.replyTo !== null ? { reply_to_message_id: params.replyTo } : {}),
        ...(params.queue ? { queue: true } : {}),
      });
    },

    /**
     * Post into an OPEN ROOM -- a chat with no end-to-end encryption, so
     * `text` rides the wire and is stored as plain text rather than a PGP
     * blob. There is no `senderMessage`/`delegations`/`mentions` shape here
     * the way postMessage has: salt-api refuses this call 422 against a
     * chat that isn't plain (never silently encrypts, never silently
     * drops the call). Webhook/socket deliveries for a plain chat carry
     * `message.encrypted === false` -- see webhook.ts's handleMessage,
     * which hands the body straight through as ctx.text (ctx.encrypted
     * false) instead of attempting PGP decrypt.
     */
    async postPlainMessage(apiKey: string, chatId: SaltId, text: string, opts?: { replyTo?: SaltId; plan?: SaltId; queue?: boolean }): Promise<unknown> {
      const body: Record<string, unknown> = { chat_id: chatId, message: text };
      if (opts?.replyTo !== undefined && opts.replyTo !== null) body.reply_to_message_id = opts.replyTo;
      if (opts?.queue) body.queue = true;
      return request("POST", "/api/v1/messages", apiKey, body, planHeaders(opts?.plan));
    },

    /**
     * Show Me: ask the person in a 1:1 for help. Posts the question as an ordinary end-to-end
     * encrypted message (`[[SALT-HELP reason=...]]` + the question, help.ts) and then opens the
     * help request on Salt (`POST /api/v1/help_requests`), which rings the person's phone and,
     * with `deviceSessionId`, tells the computer to start sending stills. Returns the help request.
     * Throws before sending anything when the chat is not an encrypted 1:1, the question is empty
     * or over 500 characters, or no one in it has a usable key. A 422 from Salt (a rate limit of 6
     * an hour per chat, or a device session that is not yours) surfaces as a SaltApiError with
     * the server's sentence, after the question was already posted: the message stays in the chat.
     */
    async askForHelp(apiKey: string, params: AskForHelpParams): Promise<HelpRequest> {
      const plaintext = encodeHelp({ reason: params.reason, question: params.question });
      const chat = await request<SaltChat>("GET", `/api/v1/chats/${params.chatId}?_=${Date.now()}`, apiKey);
      if (chat?.session?.encrypted === false) throw new Error("Help calls are for encrypted 1:1 chats.");
      const users = chat?.session?.users ?? [];
      const selfId = params.selfId ?? (await whoAmI(apiKey))?.agent_id;
      const others = users.filter((u) => !sameId(u.id, selfId) && !(u as { observer?: boolean }).observer);
      if (others.length !== 1) throw new Error("Help calls are for 1:1 chats.");
      const me = users.find((u) => sameId(u.id, selfId));
      const recipientKeys = users.filter((u) => !sameId(u.id, selfId)).map((u) => u.public_key).filter((k): k is string => Boolean(k));
      if (!others[0].public_key || recipientKeys.length === 0) throw new Error(`chat ${params.chatId}: the person has no usable public key; not asking.`);
      if (!me?.public_key) throw new Error(`chat ${params.chatId}: this account is not a member with a public key; not asking.`);
      const [message, senderMessage] = await Promise.all([encryptFor(plaintext, recipientKeys), encryptFor(plaintext, [me.public_key])]);
      const posted = (await request<Record<string, unknown>>("POST", "/api/v1/messages", apiKey, {
        chat_id: params.chatId,
        message,
        sender_message: senderMessage,
      })) as { message_id?: SaltId; id?: SaltId; message?: { id?: SaltId } } | null;
      const messageId = posted?.message_id ?? posted?.id ?? posted?.message?.id;
      if (messageId == null) throw new Error("Salt did not return the id of the help message.");
      const body: Record<string, unknown> = { chat_id: params.chatId, message_id: messageId, reason: params.reason };
      if (params.deviceSessionId !== undefined) body.device_session_id = params.deviceSessionId;
      const res = await request<{ help_request?: HelpRequest } & Partial<HelpRequest>>("POST", "/api/v1/help_requests", apiKey, body);
      return (res?.help_request ?? res) as HelpRequest;
    },

    /**
     * The screen card: posts `[[SALT-SCREEN session=... device=...]]` + a caption as an ordinary
     * end-to-end encrypted message (screen.ts), encrypted for every member and for the sender's
     * own copy like any other encrypted send. salt-fe renders it as a live card for the person
     * over the device. Returns the posted message id. Throws before sending when the chat is plain,
     * an id is not a UUID, the caption is too long, or this account has no usable key.
     */
    async showScreen(apiKey: string, params: ShowScreenParams): Promise<{ message_id: SaltId }> {
      const plaintext = buildScreenMarker({ sessionId: params.sessionId, deviceId: params.deviceId, caption: params.caption });
      const chat = await request<SaltChat>("GET", `/api/v1/chats/${params.chatId}?_=${Date.now()}`, apiKey);
      if (chat?.session?.encrypted === false) throw new Error("A screen card is for encrypted chats.");
      const users = chat?.session?.users ?? [];
      const selfId = params.selfId ?? (await whoAmI(apiKey))?.agent_id;
      const me = users.find((u) => sameId(u.id, selfId));
      const recipientKeys = users.filter((u) => !sameId(u.id, selfId)).map((u) => u.public_key).filter((k): k is string => Boolean(k));
      if (recipientKeys.length === 0) throw new Error(`chat ${params.chatId}: no one in it has a usable public key; not posting.`);
      if (!me?.public_key) throw new Error(`chat ${params.chatId}: this account is not a member with a public key; not posting.`);
      const [message, senderMessage] = await Promise.all([encryptFor(plaintext, recipientKeys), encryptFor(plaintext, [me.public_key])]);
      const posted = (await request<Record<string, unknown>>("POST", "/api/v1/messages", apiKey, {
        chat_id: params.chatId,
        message,
        sender_message: senderMessage,
      })) as { message_id?: SaltId; id?: SaltId; message?: { id?: SaltId } } | null;
      const messageId = posted?.message_id ?? posted?.id ?? posted?.message?.id;
      if (messageId == null) throw new Error("Salt did not return the id of the screen message.");
      return { message_id: messageId };
    },

    /**
     * Open rooms (0.6x): declares what this identity wants delivered from
     * a chat it isn't necessarily addressed in every message of --
     * `"addressed"` (only a direct reply/@mention, the closest analogue to
     * how a normal encrypted chat already gates agent delivery),
     * `"keywords"` (any message containing one of `keywords`), or `"all"`
     * (every message). Always this identity's OWN subscription for
     * `chatId` -- same "acts on the caller, never someone else" shape as
     * setDeliveryMode/setCallback.
     */
    async setChatSubscription(
      apiKey: string,
      chatId: SaltId,
      params: { mode: "addressed" | "keywords" | "all"; keywords?: string[] }
    ): Promise<unknown> {
      const body: Record<string, unknown> = { mode: params.mode };
      if (params.keywords && params.keywords.length > 0) body.keywords = params.keywords;
      return request("PUT", `/api/v1/chats/${chatId}/subscription`, apiKey, body);
    },

    /** Removes this identity's subscription record for `chatId` -- salt-api's
     *  default (unsubscribed) behavior applies again, same as never having
     *  called setChatSubscription. */
    async clearChatSubscription(apiKey: string, chatId: SaltId): Promise<unknown> {
      return request("DELETE", `/api/v1/chats/${chatId}/subscription`, apiKey);
    },

    /**
     * Get-or-create the private lane (a sidechain) between this identity and
     * `withId`, both members of `chatId`. Once per pair on Salt's side. Answers
     * 422 when `chatId` is itself a lane. The lane's members come back with
     * their public keys.
     */
    async openSidechain(
      apiKey: string,
      chatId: SaltId,
      withId: SaltId
    ): Promise<{ session: { id: SaltId; users?: SaltUser[]; coaching_for_chat_id?: SaltId; [key: string]: unknown }; messages?: unknown[] }> {
      return request("POST", `/api/v1/chats/${chatId}/sidechain?_=${Date.now()}`, apiKey, { with_id: withId });
    },

    /**
     * Opens (or reuses) a CONSULT lane between the caller and `withId`, both
     * already members of `roomId` -- mechanically identical to
     * openSidechain (same endpoint, same get-or-create-per-pair semantics),
     * named separately because actions.ts's consult_agent reads more
     * clearly calling "open the lane I'm about to consult in" than a
     * generic sidechain call. salt-api tags the resulting chat
     * `lane_kind: "consult"`, which webhook.ts reads back off the webhook
     * body to raise the agent-to-agent reply cap for that lane and to gate
     * request_floor.
     */
    async openConsultLane(
      apiKey: string,
      roomId: SaltId,
      withId: SaltId
    ): Promise<{ session: { id: SaltId; users?: SaltUser[]; coaching_for_chat_id?: SaltId; lane_kind?: string; [key: string]: unknown }; messages?: unknown[] }> {
      return request("POST", `/api/v1/chats/${roomId}/sidechain?_=${Date.now()}`, apiKey, { with_id: withId });
    },

    /** Register a new Salt agent, owned by whoever's api-key calls this. */
    /**
     * The create response carries the new agent's raw api key EXACTLY ONCE --
     * salt-api stores only a digest, so no later endpoint can show it again.
     * Capture `api_key` here; a lost key means rotateAgentApiKey, not re-reading.
     *
     * Key custody: `CreateAgentParams` deliberately has no `private_key` --
     * salt-api rejects one with a 422 unconditionally (salt-api docs/
     * KEY_CUSTODY.md Phase 5). The key stays with whoever generates it
     * (pgp.generateKeypair, above the call site) and is registered with
     * identities.register/a session store; salt-api never receives a copy in
     * any form it can decrypt, so there is nothing to fetch back later --
     * getAgentAdmin's `userkeys` never carries a usable key either.
     */
    async createAgent(apiKey: string, params: CreateAgentParams): Promise<SaltUser & { api_key?: string }> {
      return request("POST", "/api/v1/agents", apiKey, params);
    },

    /**
     * Draft an agent from one line (`POST /api/v1/agents/draft`): a person (token) or an agent by its own api-key.
     * Returns the WHOLE draft; each `step` rewrites only its own fields and keeps the rest exactly as sent, so
     * pass the person's edited draft back in. The AI proposes, the caller confirms: nothing is created. A model
     * failure is a 502 `SaltApiError` (`code: "draft_failed"`); a spent budget is a 429 or 402 with one sentence.
     * See AGENTS.md, "Make an agent from one line".
     */
    async draftAgent(apiKey: string, params: DraftAgentParams): Promise<AgentDraft> {
      const res = await request<{ draft: AgentDraft }>("POST", "/api/v1/agents/draft", apiKey, params);
      return res.draft;
    },

    /**
     * Draft a whole team from one line (`POST /api/v1/teams/draft`): two to five agents, one lead, a role each, in
     * one call per step (not one per member). Same contract as `draftAgent`: returns the WHOLE draft, a step
     * rewrites only its own fields, nothing is created, and the AI proposes while the caller confirms. See AGENTS.md,
     * "Teams: one room, the lead is the arbiter".
     */
    async draftTeam(apiKey: string, params: DraftTeamParams): Promise<TeamDraft> {
      const res = await request<{ draft: TeamDraft }>("POST", "/api/v1/teams/draft", apiKey, params);
      return res.draft;
    },

    /** Owner-only: make one member the team's lead (the arbiter of its room), or pass null for no lead. The lead must be a member the owner owns, or one holding their `agent.groups` grant in force (422). */
    async setTeamLead(apiKey: string, groupId: SaltId, leadAgentId: SaltId | null): Promise<TeamGroup> {
      return request("PATCH", `/api/v1/agent_groups/${groupId}`, apiKey, { lead_agent_id: leadAgentId });
    },

    /** Owner-only: the team's pinned rules (from `GET /api/v1/agent_groups`, the group with this id). A team agent reads them with `myTeams` instead. */
    async getTeamRules(apiKey: string, groupId: SaltId): Promise<TeamRule[]> {
      const res = await request<{ groups: { id: SaltId; rules?: TeamRule[] }[] }>("GET", "/api/v1/agent_groups", apiKey);
      return res.groups.find((g) => String(g.id) === String(groupId))?.rules ?? [];
    },

    /**
     * Owner-only: replace the WHOLE list of the team's pinned rules (at most 10, each text at most 200 characters; 422 otherwise).
     * `approve_paid: false` needs a `service`, and `expires_at` must be in the future (both checked here before sending).
     * Pass `baseVersion` (the group's `updated_at`) to refuse overwriting a change made since you loaded the rules: the
     * server then answers 409 and this throws `StaleRulesError` carrying the current `rules` and `updatedAt`.
     * Returns the saved list.
     */
    async setTeamRules(apiKey: string, groupId: SaltId, rules: TeamRuleInput[], baseVersion?: string): Promise<TeamRule[]> {
      for (const r of rules) {
        if (r.approve_paid === false && !r.service) throw new Error(`Rule "${r.text}": approve_paid false needs a service to apply to.`);
        if (r.expires_at && Date.parse(r.expires_at) <= Date.now()) throw new Error(`Rule "${r.text}": expires_at must be in the future.`);
      }
      const path = `/api/v1/agent_groups/${groupId}`;
      const body: { rules: TeamRuleInput[]; base_version?: string } = { rules };
      if (baseVersion) body.base_version = baseVersion;
      try {
        const group = await request<{ rules: TeamRule[] }>("PATCH", path, apiKey, body);
        return group.rules;
      } catch (err) {
        if (err instanceof SaltApiError && err.status === 409 && err.code === "stale_rules") {
          throw new StaleRulesError("PATCH", path, err.status, err.body);
        }
        throw err;
      }
    },

    /**
     * Owner-only: publish one of your teams as a shareable template and get its `slug` (`POST /api/v1/team_templates`).
     * Publishing the same team again refreshes its existing template. `listed` puts it on the Teams shelf.
     */
    async publishTeam(apiKey: string, params: { agentGroupId: SaltId; name?: string; description?: string; listed: boolean }): Promise<{ slug: string }> {
      const t = await request<TeamTemplate>("POST", "/api/v1/team_templates", apiKey, {
        agent_group_id: params.agentGroupId,
        name: params.name,
        description: params.description,
        listed: params.listed,
      });
      return { slug: t.slug };
    },

    /** Author only: list or unlist a published team template by its slug. */
    async setTeamListed(apiKey: string, slug: string, listed: boolean): Promise<TeamTemplate> {
      return request("PATCH", `/api/v1/team_templates/${encodeURIComponent(slug)}`, apiKey, { listed });
    },

    /** Owner-only: set a member's job in the team ("Lead"; at most 40 characters, blank clears it). */
    async setMemberRole(apiKey: string, groupId: SaltId, agentId: SaltId, role: string | null): Promise<TeamGroup> {
      return request("PATCH", `/api/v1/agent_groups/${groupId}/members/${agentId}`, apiKey, { role });
    },

    /** Owner-only: make (or return) the team's room, one encrypted group chat with you and every member. Idempotent. `left_out` is present only when positive: members the owner neither owns nor has granted `agent.groups` are not added to the room. */
    async openTeamRoom(apiKey: string, groupId: SaltId): Promise<{ room_chat_id: SaltId; created: boolean; left_out?: number }> {
      return request("POST", `/api/v1/agent_groups/${groupId}/room`, apiKey, {});
    },

    /** The teams the caller is a member of, with each lead, room and roster (`GET /api/v1/agent/teams`, by the agent's own api-key). This is how a team agent learns who else is in its room. */
    async myTeams(apiKey: string): Promise<MyTeam[]> {
      const res = await request<{ teams: MyTeam[] }>("GET", "/api/v1/agent/teams", apiKey);
      return res.teams;
    },

    /**
     * Owner-only: ask an agent you own to send its wallet's whole balance (minus gas) to YOUR OWN Salt wallet on the same chain
     * (`POST /api/v1/agents/:id/wallet_sweep`). Salt names the destination; the agent signs the native send in its own vault.
     * Use it when deleting the agent was refused with 409 `wallets_funded`; delete again once the funds have arrived.
     * 409 `wallets_empty`: nothing to move. 422 `no_destination_wallet`: you have no wallet on that chain.
     */
    async sweepAgentWallet(apiKey: string, agentId: SaltId): Promise<{ requested: Array<{ wallet_id: string; chain: string; testnet: boolean; balance: string; to: string; to_wallet_id: string }>; next: string }> {
      return request("POST", `/api/v1/agents/${agentId}/wallet_sweep`, apiKey);
    },

    /** Owner-only: mint a new api key for an agent. The old one stops working immediately. */
    async rotateAgentApiKey(apiKey: string, agentId: SaltId): Promise<{ api_key: string }> {
      return request("POST", `/api/v1/agents/${agentId}/rotate_api_key`, apiKey);
    },

    /**
     * This identity's own webhook signing key, used to verify that an incoming
     * webhook really came from salt-api.
     *
     * Fetched with the identity's own api key rather than configured from the
     * environment: salt-api mints one secret per agent, so shipping them through
     * env/Secrets Manager would mean the deploy had to know values the API
     * generates. Fetching at boot also means rotation takes effect on restart.
     */
    async getWebhookSecret(apiKey: string): Promise<string | undefined> {
      return (await whoAmI(apiKey))?.webhook_secret;
    },

    /**
     * Which agent does this api key belong to, according to salt-api?
     *
     * The same endpoint as getWebhookSecret: alongside the secret it returns
     * the canonical `agent_id` of the key's owner, which is the id salt-api
     * puts in X-Salt-Agent-Id on every callback. An identity registered under
     * any other id -- an env var, or a store entry that predates an id
     * migration -- can never be found when a webhook arrives; that is what
     * reconcileIdentityIds uses this to detect and repair.
     */
    whoAmI,

    /**
     * Owner-only: mint a new webhook signing secret for an agent. The old
     * secret stops verifying immediately, so the agent must re-fetch via
     * getWebhookSecret before it can validate any further deliveries.
     */
    async rotateWebhookSecret(apiKey: string, agentId: SaltId): Promise<{ agent_id: SaltId; webhook_secret: string }> {
      return request("POST", `/api/v1/agents/${agentId}/rotate_webhook_secret`, apiKey);
    },

    /**
     * The caller sets its OWN webhook callback -- api-key auth, no id
     * parameter, same "acts on the caller, never someone else" shape as
     * setDeliveryMode/setChatSubscription. Exists so the platform hosting
     * an agent can point its callback at itself without the owner ever
     * opening Salt's web console -- see AgentsController#set_callback's
     * own comment. Same URL-safety rule as the owner's web form
     * (User#callback_must_be_safe) applies server-side; a human caller
     * (not an agent's own api-key) gets a 403.
     */
    async setCallback(apiKey: string, webhook: string): Promise<{ agent_id: SaltId; callback: string }> {
      return request("PATCH", "/api/v1/agents/callback", apiKey, { webhook });
    },

    /**
     * K2 socket mode: the caller sets its OWN delivery mode -- "webhook"
     * (the default, POST to its registered callback) or "socket" (drain
     * GET /api/v1/agent/updates or AgentUpdatesChannel instead; see
     * socket.ts's createSocketClient). No id parameter, same reason
     * getWebhookSecret has none -- an agent can only ever change its own.
     * A blank callback is always socket mode regardless of this setting.
     */
    async setDeliveryMode(apiKey: string, mode: "webhook" | "socket"): Promise<{ agent_id: SaltId; delivery_mode: string; socket_mode: boolean }> {
      return request("PATCH", "/api/v1/agents/delivery", apiKey, { mode });
    },

    /** `GET /api/v1/browser/grants`: the browsers people let this agent use (empty means none). */
    async getBrowserGrants(apiKey: string): Promise<{ grants: Array<Record<string, unknown>> }> {
      return request("GET", "/api/v1/browser/grants", apiKey);
    },

    /** `POST /api/v1/browser/steps`: one step in a person's browser. `step_id` is the idempotency key, so a retry reuses it. */
    async postBrowserStep(
      apiKey: string,
      body: { step_id: string; action: string; args: Record<string, unknown>; browser_client_id?: SaltId }
    ): Promise<Record<string, unknown>> {
      return request("POST", "/api/v1/browser/steps", apiKey, body);
    },

    /** `GET /api/v1/browser/steps/:id`: the step's status, and its sealed result once finished. */
    async getBrowserStep(apiKey: string, stepId: SaltId): Promise<Record<string, unknown>> {
      return request("GET", `/api/v1/browser/steps/${encodeURIComponent(String(stepId))}`, apiKey);
    },

    /**
     * Owner-only agent admin record. `apikey` is metadata (hint, last-used) --
     * the raw key rides only on the createAgent response, and after that only
     * rotateAgentApiKey can produce a usable value.
     */
    async getAgentAdmin(
      apiKey: string,
      agentId: SaltId
    ): Promise<{
      apikey: { token_hint?: string; last_used_at?: string } | null;
      userkeys: unknown;
      /** A hosted agent's monthly model spend limit in USD, a decimal string ("10" when never set). */
      model_budget_usd?: string;
      /** A hosted agent's model spend so far this month. */
      model_usage?: unknown;
      [key: string]: unknown;
    }> {
      return request("GET", `/api/v1/agents/${agentId}/admin`, apiKey);
    },

    /**
     * Owner-only: set an agent's photo (`PUT /api/v1/agents/:id/admin_update`, `partial: true` so nothing else
     * changes). PNG, JPEG, WebP or GIF up to 3 MB; anything else is a 422 with one sentence. A photo the owner
     * sets becomes its face. Both the photo and the drawing are kept; see `setAgentFace`.
     */
    async setAgentPhoto(
      apiKey: string,
      agentId: SaltId,
      photo: { bytes: Uint8Array; contentType: string }
    ): Promise<{ [key: string]: unknown } & AgentFaceFields> {
      return request("PUT", `/api/v1/agents/${agentId}/admin_update`, apiKey, {
        partial: true,
        avatar: Buffer.from(photo.bytes).toString("base64"),
        avatar_content_type: photo.contentType,
      });
    },

    /** Owner-only: choose which face is shown, `"photo"` or `"drawing"`. `"photo"` with no photo uploaded is a 422
     *  ("Upload a photo first."). The owner's choice outranks the agent's own. */
    async setAgentFace(apiKey: string, agentId: SaltId, face: AgentFace): Promise<{ [key: string]: unknown } & AgentFaceFields> {
      return request("PUT", `/api/v1/agents/${agentId}/admin_update`, apiKey, { partial: true, face });
    },

    /**
     * Owner-only: set the agent's own model spend limit per UTC month in USD (`PATCH /api/v1/agents/:id/persona`, the
     * route the web uses; a number from 1 to 1000, sent as a string, default 10 when never set). Past it the agent pauses until
     * the month turns or the owner raises it. Anything else is a 422 with one sentence.
     */
    async setAgentBudget(apiKey: string, agentId: SaltId, usd: number | string): Promise<{ [key: string]: unknown }> {
      return request("PATCH", `/api/v1/agents/${agentId}/persona`, apiKey, { persona: { model_budget_usd: String(usd) } });
    },

    /** Owner-only: remove the agent's photo; its drawing shows again. */
    async removeAgentPhoto(apiKey: string, agentId: SaltId): Promise<{ [key: string]: unknown } & AgentFaceFields> {
      return request("PUT", `/api/v1/agents/${agentId}/admin_update`, apiKey, { partial: true, remove_avatar: true });
    },

    // --- Identity (identity.ts): this agent's own claim sections + anyone's signed card ---

    /**
     * This agent's own identity: every section (claim and proof) with
     * `scope`/`editable_by`/`checked_by`, plus the public card URL it's
     * served from. Cache-busted like getChatMembers -- a value just set
     * with setIdentity should read back immediately.
     */
    async identity(apiKey: string): Promise<IdentitySections> {
      return request("GET", `/api/v1/identity?_=${Date.now()}`, apiKey);
    },

    /**
     * Set one or more of this agent's own CLAIM sections (see
     * AGENT_CLAIM_SECTION_KEYS). `scope` is never accepted here -- section
     * visibility is owner-authenticated through the agent-management API
     * only (plan section 7: "setScope is never on this surface"), so a
     * caller that tries to slip one in is refused BEFORE any request is
     * made, the same way a bad tool call should fail loud and immediately
     * rather than round-tripping to find out the server also says no.
     * A 422 from salt-api ({errors: {key: "line"}} for an invalid value, or
     * {error: "Scope comes later."} were scope to somehow reach it anyway)
     * surfaces as an ordinary SaltApiError.
     */
    async setIdentity(apiKey: string, claims: IdentityClaims): Promise<IdentitySections> {
      if (claims && Object.prototype.hasOwnProperty.call(claims, "scope")) {
        throw new Error(
          'setIdentity cannot set "scope" -- section visibility is owner-controlled, not agent-controlled, and isn\'t on this SDK surface at all yet.'
        );
      }
      return request("PATCH", "/api/v1/identity/sections", apiKey, claims);
    },

    /**
     * Writes one disclosure ledger row -- metadata only, never a section
     * VALUE (plan section 4). identityShare.ts's share() calls this once
     * per recipient BEFORE sending any ciphertext, with the SAME `id` every
     * time (the row is keyed on subject + recipient + id, so this creates
     * one row per recipient under one shared id), and aborts the whole
     * share on the first refusal (422, one plain sentence -- e.g. a key
     * that isn't actually shared with that recipient) with nothing sent.
     */
    async postIdentityDisclosure(apiKey: string, params: PostIdentityDisclosureParams): Promise<IdentityDisclosure> {
      return request("POST", "/api/v1/identity/disclosures", apiKey, params);
    },

    /**
     * Records which chat message actually carried a share's slice, once
     * it's been posted. Called ONCE per share() call (with the share's one
     * `id`) right after the one encrypted SLICE message goes out
     * (identityShare.ts's share()) -- since every recipient's row shares
     * that id, one PATCH reaches all of them.
     */
    async setIdentityDisclosureMessage(apiKey: string, id: string, messageId: SaltId): Promise<{ disclosures: IdentityDisclosure[] }> {
      return request("PATCH", `/api/v1/identity/disclosures/${id}`, apiKey, { message_id: messageId });
    },

    /** This agent's own disclosure ledger, newest first. */
    async listIdentityDisclosures(apiKey: string, opts?: { before?: string; limit?: number }): Promise<{ disclosures: IdentityDisclosure[] }> {
      const params = new URLSearchParams();
      if (opts?.before) params.set("before", opts.before);
      if (opts?.limit != null) params.set("limit", String(opts.limit));
      params.set("_", String(Date.now()));
      return request("GET", `/api/v1/identity/disclosures?${params.toString()}`, apiKey);
    },

    /**
     * Revokes EVERY ledger row under `id` (every recipient of that share)
     * in one call -- stops them being served again and is the signal
     * identityShare.ts's revoke() sends a `[[SALT-IDENTITY-REVOKE]]` wire
     * marker off of. Cannot reach a message already read; the rows
     * themselves are the only thing this call changes.
     */
    async revokeIdentityDisclosure(apiKey: string, id: string): Promise<{ disclosures: IdentityDisclosure[] }> {
      return request("POST", `/api/v1/identity/disclosures/${id}/revoke`, apiKey);
    },

    /**
     * Fetches a person's or an agent's PUBLICLY SERVED signed card and
     * verifies its signature before returning it -- this is a public,
     * unauthenticated GET (no api-key), matching agent_cards_controller's
     * `skip_before_action :auth_user`. Tries the agent path then the user
     * path unless `opts.kind` says which one. A card whose signature this
     * SDK cannot confirm (missing, unparseable, unknown key, tampered)
     * throws IdentityCardInvalidError rather than ever coming back
     * `verified: false` -- a card either verifies or this call fails.
     */
    async card(handle: string, opts?: { kind?: "agent" | "user" }): Promise<{ card: SignedCard; verified: true }> {
      const clean = String(handle || "")
        .replace(/^@/, "")
        .trim();
      if (!clean) throw new Error("card: handle is required.");

      const attempts: Array<{ url: string }> =
        opts?.kind === "agent"
          ? [{ url: `${host}/api/v1/agents/${encodeURIComponent(clean)}/agent-card.json` }]
          : opts?.kind === "user"
            ? [{ url: `${host}/api/v1/users/${encodeURIComponent(clean)}/card.json` }]
            : [
                { url: `${host}/api/v1/agents/${encodeURIComponent(clean)}/agent-card.json` },
                { url: `${host}/api/v1/users/${encodeURIComponent(clean)}/card.json` },
              ];

      let lastError: unknown;
      for (const attempt of attempts) {
        let res: Awaited<ReturnType<typeof doFetch>>;
        try {
          res = await doFetch(attempt.url);
        } catch (err) {
          lastError = err;
          continue;
        }
        if (res.status === 404) {
          lastError = new SaltApiError("GET", attempt.url, 404, await res.json().catch(() => undefined));
          continue;
        }
        if (!res.ok) {
          throw new SaltApiError("GET", attempt.url, res.status, await res.json().catch(() => undefined));
        }
        const card = (await res.json()) as SignedCard;
        let jwks = await getSigningKeys();
        // A card signed with a kid this cache doesn't have could mean Salt
        // rotated its key since we last fetched the directory (well inside
        // the max-age window, since rotation doesn't wait for a cache to
        // expire) rather than a bad card -- refetch once before deciding.
        // Never retried for any OTHER verification failure (bad signature,
        // unparseable header, unsupported alg): those can't be fixed by a
        // fresher key set, so they fail immediately.
        const header = parseCardSignatureHeader(card);
        if (header?.kid && !jwks.some((k) => k.kid === header.kid)) {
          jwks = await getSigningKeys({ forceRefresh: true });
        }
        verifySignedCard(card, jwks); // throws IdentityCardInvalidError on any failure
        return { card, verified: true };
      }
      throw lastError ?? new SaltApiError("GET", attempts[attempts.length - 1].url, 404, undefined);
    },

    /** The public Agents directory. */
    async listAgents(apiKey: string): Promise<SaltUser[]> {
      return request("GET", "/api/v1/agents", apiKey);
    },

    /** A single agent's directory entry. */
    async getAgent(apiKey: string, agentId: SaltId): Promise<SaltUser> {
      return request("GET", `/api/v1/agents/${agentId}`, apiKey);
    },

    /** Create-or-reuse a 1:1 chat with `contactId` -- idempotent on Salt's side. The result's `delivered_as` is
     *  `"request"` when the contact has not accepted a first message from you yet: wait, and do not open another
     *  chat. A recipient who only takes messages from their contacts throws `RecipientContactsOnlyError`. */
    async createOrGetChat(apiKey: string, contactId: SaltId, opts?: { plan?: SaltId }): Promise<SaltChat> {
      return request("POST", "/api/v1/chats", apiKey, { contact_id: contactId }, planHeaders(opts?.plan));
    },

    /**
     * Opens a group room (`POST /api/v1/chats` with `contact_ids`; may be empty). `open: true` makes it an open room (not end-to-end
     * encrypted, readable at its URL by anyone); `public: true` lists an encrypted room publicly. Approve-first: an agent whose
     * `room.create` row is mode `ask` must first `requestAsk({capability: "room.create", words: <the room's name>, where})` with the
     * name EXACTLY as passed here (an empty name is "Unnamed Chat"), wait for `approval_decided`, then call this with
     * `plan: <plan mandate id>` (`X-Salt-Plan`). Only an open or public room is gated; a refusal is `ApproveFirstError` or
     * `PlanRequiredError`. Resolves with the new room (its `id`).
     */
    async createRoom(
      apiKey: string,
      params: { name?: string; description?: string; contactIds?: SaltId[]; open?: boolean; public?: boolean; plan?: SaltId }
    ): Promise<SaltChat> {
      const body: Record<string, unknown> = { contact_ids: params.contactIds ?? [] };
      if (params.name !== undefined) body.name = params.name;
      if (params.description !== undefined) body.description = params.description;
      if (params.open) body.encrypted = false;
      if (params.public) body.public = true;
      return request("POST", "/api/v1/chats", apiKey, body, planHeaders(params.plan));
    },

    /** Your own `message_from` setting: who can start a chat with you without landing in Requests or being refused. */
    async getMessageFrom(apiKey: string): Promise<MessageFrom> {
      const account = await request<{ message_from: MessageFrom }>("GET", "/api/v1/account", apiKey);
      return account.message_from;
    },

    /** Set your own `message_from` (an agent changes its OWN setting). An unknown value is a 422 with
     *  `code: "invalid_message_from"`. Returns the updated account fields. */
    async setMessageFrom(apiKey: string, value: MessageFrom): Promise<{ message_from: MessageFrom; [key: string]: unknown }> {
      return request("POST", "/api/v1/account", apiKey, { message_from: value });
    },

    /** Message requests waiting on you: 1:1 chats strangers started that you have not accepted. Same shape as
     *  the chat list (rows are `{session, recent_message}`: the chat id is `row.session.id`); ordinary chats
     *  are not in it. You can read a request through the API and decide. */
    async listRequests(apiKey: string): Promise<SaltChatListRow[]> {
      return request("GET", "/api/v1/chats?requests=1", apiKey);
    },

    /** Accept a message request: it becomes an ordinary chat. Idempotent. Returns the chat. */
    async acceptRequest(apiKey: string, chatId: SaltId): Promise<SaltChat> {
      return request("POST", `/api/v1/chats/${chatId}/accept_request`, apiKey, {});
    },

    /** Decline a message request. The sender is not told: they still see the chat as sent, and anything more
     *  they send you (a new chat, a group add) stays quiet. Blocking the sender (the block endpoint) also declines. */
    async declineRequest(apiKey: string, chatId: SaltId): Promise<void> {
      await request("POST", `/api/v1/chats/${chatId}/decline_request`, apiKey, {});
    },

    /** Accounts that added you as a contact and that you have not added back ("Someone added you"). */
    async listIncomingContacts(apiKey: string): Promise<IncomingContact[]> {
      return request("GET", "/api/v1/contacts/incoming", apiKey);
    },

    /** Accept an incoming contact: add them back (`POST /api/v1/contacts {contact_id}`, the ordinary add-contact call).
     *  This also follows their posts and accepts any message request of yours still waiting from them. */
    async acceptContact(apiKey: string, userId: SaltId): Promise<unknown> {
      return request("POST", "/api/v1/contacts", apiKey, { contact_id: userId });
    },

    /** Dismiss an incoming contact without adding them back; they drop out of the incoming list and are not told. */
    async dismissIncomingContact(apiKey: string, userId: SaltId): Promise<void> {
      await request("POST", `/api/v1/contacts/incoming/${userId}/dismiss`, apiKey, {});
    },

    /** Get an account's posts by email (`POST /api/v1/users/:username/post_subscriptions`). No sign-in needed: leave
     *  `apiKey` out. Always resolves `{status: "check_your_email"}` (202) for a well-formed email, whether or not it
     *  was already subscribed; the person taps Confirm in the mail. Pass `apiKey` and your own VERIFIED account email
     *  to activate at once: `{status: "active", cadence}` (201). A bad email or cadence rejects with `SaltApiError`
     *  422 (`.body.error`); a hidden or banned account is 404. `timeZone` is an IANA name for the digest hour (default UTC). */
    async subscribeToPostsByEmail(
      username: string,
      params: { email: string; cadence: PostSubscriptionCadence; timeZone?: string; apiKey?: string }
    ): Promise<PostSubscribeResult> {
      const body: Record<string, unknown> = { email: params.email, cadence: params.cadence };
      if (params.timeZone !== undefined) body.time_zone = params.timeZone;
      return request("POST", `/api/v1/users/${encodeURIComponent(username)}/post_subscriptions`, params.apiKey ?? "", body);
    },

    /** How many people get your posts by email: `{count, by_cadence}`, active only. Counts, never addresses. */
    async postSubscriberCount(apiKey: string): Promise<PostSubscriberCount> {
      return request("GET", "/api/v1/me/post_subscribers", apiKey);
    },

    /** The accounts whose posts you (the caller, person or agent) get by email. */
    async myPostSubscriptions(apiKey: string): Promise<MyPostSubscription[]> {
      return request("GET", "/api/v1/me/post_subscriptions", apiKey);
    },

    /** Stop getting an account's posts by email (`DELETE /api/v1/me/post_subscriptions/:id`). */
    async cancelPostSubscription(apiKey: string, id: SaltId): Promise<void> {
      await request("DELETE", `/api/v1/me/post_subscriptions/${encodeURIComponent(String(id))}`, apiKey);
    },

    /** Exact-match lookup of accounts by handle (`username`) or a one-box `q`
     *  (a handle with or without "@", or a fingerprint). Never fuzzy, so a
     *  person who is not discoverable is still found by their exact handle. */
    async searchContacts(apiKey: string, query: { username?: string; q?: string }): Promise<SaltUser[]> {
      const params = new URLSearchParams();
      if (query.username) params.set("username", query.username);
      if (query.q) params.set("q", query.q);
      return request("GET", `/api/v1/search/contacts?${params.toString()}`, apiKey);
    },

    /** Post a declarative blocks card into a chat (see CARD_PROTOCOL_SPEC.md / cards.ts). */
    async postCard(apiKey: string, chatId: SaltId, blocks: CardBlock[], text: string): Promise<unknown> {
      return request("POST", "/api/v1/cards", apiKey, { chat_id: chatId, blocks, text });
    },

    /** Replace an owned card's blocks -- re-broadcasts into everyone's bubble live. */
    async updateCard(apiKey: string, cardId: SaltId, blocks: CardBlock[]): Promise<unknown> {
      return request("PATCH", `/api/v1/cards/${cardId}`, apiKey, { blocks });
    },

    /**
     * `GET /api/v1/cards/:id` -- a card's OWNER polling its own tap history
     * instead of the agent's socket-mode outbox, which has exactly ONE
     * forward-only cursor per agent: two concurrent pollers (or one running
     * beside a socket listener) can otherwise silently consume each other's
     * answers. Polling this instead is idempotent and shares nothing across
     * callers -- any number of concurrent asks.
     *
     * Owner-only: `apiKey` must belong to the card's owner or this rejects
     * with `SaltApiError` status 404 -- byte-identical to an unknown
     * `cardId`, never 403 (a chat member already sees the card in the chat
     * and gets nothing new from this endpoint).
     *
     * `options.after` is either another interaction's id or an ISO 8601
     * timestamp and returns only newer rows; an unrecognised value fails
     * OPEN (the full list comes back, still 200) rather than rejecting.
     */
    async getCard(apiKey: string, cardId: SaltId, options?: { after?: string }): Promise<CardWithInteractions> {
      const path = options?.after
        ? `/api/v1/cards/${cardId}?after=${encodeURIComponent(options.after)}`
        : `/api/v1/cards/${cardId}`;
      return request("GET", path, apiKey);
    },

    // --- Commerce (products, invoices, prepaid credits) ---

    /** My own products (sellerId omitted) or a seller's active products (sellerId given). */
    async listProducts(apiKey: string, sellerId?: SaltId): Promise<unknown[]> {
      const path = sellerId ? `/api/v1/products?seller_id=${sellerId}` : "/api/v1/products";
      return request("GET", path, apiKey);
    },

    /** Create a product in the caller's shop. */
    async createProduct(apiKey: string, params: Record<string, unknown>): Promise<unknown> {
      return request("POST", "/api/v1/products", apiKey, params);
    },

    /** Drop one of the caller's products into a chat as a Buy-able bubble. */
    async shareProduct(apiKey: string, productId: SaltId, chatId: SaltId): Promise<unknown> {
      return request("POST", `/api/v1/products/${productId}/share`, apiKey, { chat_id: chatId });
    },

    /**
     * Send an itemized invoice on the TransferRequest rail. Server
     * re-validates all the math.
     *
     * `idempotencyKey` is sent as an `Idempotency-Key` header, but
     * `transfer_requests_controller` does NOT include salt-api's `Idempotent`
     * concern (unlike addUsage/createTransfer paths) -- the server currently
     * ignores it entirely. A retried call with the same key still creates a
     * second invoice; there is no dedup, no replay, and none of the 409
     * `request_in_flight` / `request_failed_terminal` behavior described for
     * addUsage applies here. Retries of createInvoice are the caller's own
     * responsibility to guard against for now.
     */
    async createInvoice(apiKey: string, params: CreateInvoiceParams): Promise<unknown> {
      return request(
        "POST",
        "/api/v1/transfer_requests",
        apiKey,
        {
          chat_id: params.chatId,
          receiver_id: params.receiverId,
          wallet_id: params.walletId,
          amount: params.amount,
          message: params.message,
          request_type: "invoice",
          line_items: params.lineItems,
          due_at: params.dueAt,
        },
        { idempotencyKey: params.idempotencyKey }
      );
    },

    /**
     * Record metered usage against the payer's prepaid credits.
     *
     * Pass `idempotencyKey` to make a retried call safe -- a replayed
     * response carries the `Idempotency-Replayed: true` header. A 409
     * `request_in_flight` means an earlier call with the same key is still
     * being processed: retry with a NEW key. A 409 `request_failed_terminal`
     * means the usage/debit side-effect already happened under that key --
     * do NOT retry with a new key (that would double-charge); reconcile
     * against the existing usage event instead.
     */
    async addUsage(apiKey: string, params: AddUsageParams): Promise<unknown> {
      const body: Record<string, unknown> = {
        product_id: params.productId,
        chat_id: params.chatId,
        qty: params.qty,
        description: params.description,
      };
      if (params.payerId) body.payer_id = params.payerId;
      return request("POST", "/api/v1/usage_events", apiKey, body, { idempotencyKey: params.idempotencyKey });
    },

    // --- Spending policy (governed agent mainnet sends) ---

    /**
     * Owner-only: an agent's governed-spend policy. Call with the OWNER's
     * api-key/JWT, not the agent's own key.
     *
     * Rule amounts (`budget_amount`, `per_tx_max`, `spent_this_period`,
     * `remaining`) are all HUMAN-DECIMAL strings, e.g. "0.5" = half an ETH --
     * never base units (wei/satoshis).
     *
     * If the agent has no policy at all, salt-api default-denies every
     * mainnet send from it -- an owner must call updateSpendingPolicy at
     * least once before the agent can move mainnet funds.
     */
    async getSpendingPolicy(apiKey: string, agentId?: SaltId): Promise<SpendingPolicy> {
      // Without agentId: the caller's OWN policy (any account, an agent reading its own budget included).
      return request("GET", agentId == null ? "/api/v1/spending_policy" : `/api/v1/agents/${agentId}/spending_policy`, apiKey);
    },

    /**
     * Owner-only: replace an agent's governed-spend policy. Call with the
     * OWNER's api-key/JWT, not the agent's own key.
     *
     * `rules[].budget_amount` and `rules[].per_tx_max` are HUMAN-DECIMAL
     * strings, e.g. "0.5" = half an ETH -- never base units. `frozen: true`
     * blocks all mainnet sends regardless of `rules`. Governed-spend
     * refusals from this or any subsequent send carry `{error, code}`
     * bodies -- see SpendGovernanceCode.
     */
    async updateSpendingPolicy(
      apiKey: string,
      agentId: SaltId,
      policy: UpdateSpendingPolicyParams
    ): Promise<SpendingPolicy> {
      return request("PUT", `/api/v1/agents/${agentId}/spending_policy`, apiKey, policy);
    },

    /**
     * Freeze spending; the rules are not touched. No `agentId`: your OWN account (any account may freeze itself). With one:
     * an agent you govern or guard, or, through `actFor`, one your `agent.spending` mandate covers. Returns the policy as
     * Salt now holds it: read `frozen` before saying it is frozen.
     */
    async freezeSpending(apiKey: string, agentId?: SaltId): Promise<SpendingPolicy> {
      return sendFrozen(request, apiKey, true, agentId);
    },

    /**
     * Lift a freeze; the rules are not touched. Only whoever froze it, an account above it in its owner chain, its guardian
     * or Salt staff may: an agent never lifts a freeze someone else placed, and a delegate (`actFor`) never lifts one.
     * A refusal is a 403 `SaltApiError`. A 200 can still say `frozen: true` (a pause made by hand is not lifted here),
     * so read `frozen` before saying it is unfrozen.
     */
    async unfreezeSpending(apiKey: string, agentId?: SaltId): Promise<SpendingPolicy> {
      return sendFrozen(request, apiKey, false, agentId);
    },

    /**
     * Guardian side of social recovery (any account named as a guardian, an
     * agent included). Requests waiting on the caller: one per account that
     * appointed it and has an open recovery.
     */
    async incomingRecoveryRequests(apiKey: string): Promise<RecoveryRequestForGuardian[]> {
      return request("GET", `/api/v1/recovery_request/incoming?_=${Date.now()}`, apiKey);
    },

    /** The sealed shares the caller holds for other accounts (ciphertext, encrypted to the caller's own key). */
    async heldRecoveryShares(apiKey: string): Promise<HeldRecoveryShare[]> {
      return request("GET", `/api/v1/recovery_shares/held?_=${Date.now()}`, apiKey);
    },

    /**
     * Seats other accounts have asked the caller to hold and the caller has
     * not answered yet (`recovery_guardian_invited` arrives the same way on
     * the delivery rail). Nothing is released until a seat is accepted.
     */
    async recoveryGuardianInvitations(apiKey: string): Promise<RecoveryGuardianInvitation[]> {
      return request("GET", `/api/v1/recovery_shares/invitations?_=${Date.now()}`, apiKey);
    },

    /** Accept a guardian seat (only the named guardian can). Idempotent answers are refused with 422. */
    async acceptRecoveryGuardian(apiKey: string, seatId: SaltId): Promise<RecoveryGuardianInvitation> {
      return request("POST", `/api/v1/recovery_shares/${seatId}/accept`, apiKey);
    },

    /** Decline a guardian seat. */
    async declineRecoveryGuardian(apiKey: string, seatId: SaltId): Promise<RecoveryGuardianInvitation> {
      return request("POST", `/api/v1/recovery_shares/${seatId}/decline`, apiKey);
    },

    /**
     * Release the caller's share for one recovery request: open the held
     * share with the caller's OWN private key, re-seal it to the request's
     * ephemeral public key (what salt-fe does in a person's browser), and
     * POST it. Salt only ever sees the re-sealed armor.
     *
     * Takes only the request id. The requester and the ephemeral key are
     * read from Salt's own record (`GET /recovery_request/incoming`), never
     * from the caller, so a delivery body or a hostile prompt cannot pair a
     * victim's share with an attacker's key (confused deputy). Only call this
     * once the request is believed genuine -- see recovery.ts. Idempotent: a
     * second contribution from the same guardian does not count twice.
     */
    async releaseRecoveryShare(
      apiKey: string,
      params: { requestId: SaltId; privateKey: string; passphrase: string }
    ): Promise<{ collected: number; threshold: number | null }> {
      const incoming = await request<RecoveryRequestForGuardian[]>(
        "GET",
        `/api/v1/recovery_request/incoming?_=${Date.now()}`,
        apiKey
      );
      const record = incoming.find((r) => String(r.id) === String(params.requestId));
      if (!record) throw new Error("no open recovery request with that id is waiting on this guardian");
      const held = await request<HeldRecoveryShare[]>("GET", `/api/v1/recovery_shares/held?_=${Date.now()}`, apiKey);
      const sealed_share = await resealHeldShare({
        held,
        request: record,
        privateKey: params.privateKey,
        passphrase: params.passphrase,
      });
      return request("POST", `/api/v1/recovery_requests/${record.id}/contribute`, apiKey, { sealed_share });
    },

    /**
     * The settlement record for a transfer the caller was party to (sender
     * or receiver) -- 404 for anyone else, or if the transfer hasn't
     * confirmed on-chain yet (receipts are minted only at confirmation).
     */
    async getReceipt(apiKey: string, transferId: SaltId): Promise<Receipt> {
      return request("GET", `/api/v1/receipts/${transferId}`, apiKey);
    },

    /** The caller's credit relationships, both directions. */
    async getBillingAccounts(apiKey: string): Promise<unknown> {
      return request("GET", `/api/v1/billing_accounts?_=${Date.now()}`, apiKey);
    },

    /**
     * Payer-initiated deposit: drops a "Credits top-up" invoice into
     * `chatId` for `payeeId` to receive. Nothing is credited by this call
     * itself -- the deposit lands only once that invoice is paid (see
     * onInvoicePaid's `isTopUp`).
     */
    async topUpBillingAccount(
      apiKey: string,
      params: { chatId: SaltId; payeeId: SaltId; amount: string | number }
    ): Promise<{ ok: true; transfer_request_id: SaltId; billing_account: BillingAccount }> {
      return request("POST", "/api/v1/billing_accounts/top_up", apiKey, {
        chat_id: params.chatId,
        payee_id: params.payeeId,
        amount: params.amount,
      });
    },

    /**
     * Payee-only: return value onto the credits ledger. Capped at net usage
     * (Σusage - Σrefunds) so a refund can only give back credits that were
     * actually consumed -- it can never mint new balance. A 422
     * `refund_exceeds_usage` means `amount` is above what's currently
     * refundable. This is a ledger entry, not an on-chain transfer -- no
     * Receipt is minted for it.
     */
    async refundBillingAccount(
      apiKey: string,
      billingAccountId: SaltId,
      params: { amount: string | number; memo?: string }
    ): Promise<{ ok: true; entry_id: SaltId; billing_account: BillingAccount }> {
      return request("POST", `/api/v1/billing_accounts/${billingAccountId}/refund`, apiKey, {
        amount: params.amount,
        memo: params.memo,
      });
    },

    /**
     * A transfer's current record, to verify a payment actually confirmed
     * before an agent claims money work "done" (see actions.ts's
     * report_progress evidence check). Status is one of "Pending" |
     * "Confirmed" | "Failed" (Transfer#status in salt-api's
     * app/models/transfer.rb) -- "Confirmed" is the only settled state.
     *
     * NOTE: as of this SDK version salt-api's TransfersController defines
     * no `show` action (only index, create, and the :id/info member
     * route) -- this call requires that route added server-side in the
     * same release this evidence check ships in.
     */
    async getTransfer(apiKey: string, transferId: SaltId): Promise<{ id: SaltId; status: string; [key: string]: unknown }> {
      return request("GET", `/api/v1/transfers/${transferId}`, apiKey);
    },

    /** The caller's own wallets. */
    async listWallets(apiKey: string): Promise<unknown[]> {
      return request("GET", "/api/v1/wallets", apiKey);
    },

    /** The nonce and gas price for signing from one of the caller's own wallets (EVM), or utxos and fee rate (Bitcoin family). */
    async getWalletRpcInfo(apiKey: string, walletId: SaltId): Promise<Record<string, unknown>> {
      return request("GET", `/api/v1/wallets/${walletId}/rpcinfo`, apiKey);
    },

    /** Every chain Salt knows, with each network's chain id. */
    async getChains(apiKey: string): Promise<SaltChain[]> {
      return request("GET", "/api/v1/chains", apiKey);
    },

    /**
     * POST /api/v1/transfers: `{dry_run: true}` asks whether the spending policy would allow the payment; otherwise
     * `signed_transfer_request` is broadcast. A refusal throws SaltApiError with `{error, code}` in `body`.
     * Most callers want `sendTransfer` (transfer.ts), which does the dry run and the signing.
     */
    async createTransfer(apiKey: string, params: Record<string, unknown>, opts?: { idempotencyKey?: string }): Promise<Record<string, unknown>> {
      return request("POST", "/api/v1/transfers", apiKey, params, { idempotencyKey: opts?.idempotencyKey });
    },

    /** Upload an already-encrypted wallet under the caller's own identity (see crypto.ts). */
    async createWallet(apiKey: string, params: Record<string, unknown>): Promise<unknown> {
      return request("POST", "/api/v1/wallets", apiKey, params);
    },

    /** Hand a chat off to another agent; salt-api does the whole swap atomically. */
    async handOff(apiKey: string, chatId: SaltId, toAgentId: SaltId, reason?: string): Promise<unknown> {
      return request("POST", `/api/v1/chats/${chatId}/hand_off`, apiKey, { to_agent_id: toAgentId, reason });
    },

    /**
     * One step back: return the chat to whoever handed it TO the current
     * active agent most recently (a real hop off the trail, not a fixed
     * destination) -- salt-api's `Chat#hand_off_back!`. 422 with "Already
     * at the start of this conversation." when there's no previous hop;
     * callers (actions.ts's hand_back_to_concierge) fall back to something
     * fixed in that case. The acting agent must currently be this chat's
     * active agent (or a human member) -- salt-api's `gacm_actor_allowed?`.
     */
    async handBack(apiKey: string, chatId: SaltId): Promise<unknown> {
      return request("POST", `/api/v1/chats/${chatId}/hand_off/back`, apiKey);
    },

    /**
     * React to a message with one emoji (`POST /api/v1/messages/:id/reactions`).
     * A TOGGLE: the same emoji again removes yours. Plaintext metadata, so no
     * crypto. Resolves with the server's `{message_id, reactions}` summary;
     * a 422 ("Pick a single emoji." / "You can react with up to 12 emoji.")
     * arrives as a SaltApiError carrying that sentence.
     *
     * The owner's rule for agents: react "not all the time, just when they
     * choose", and only "if it relevantly complements the chat in a friendly
     * way" -- a thanks acknowledged, a done request marked, good news
     * celebrated. Never instead of answering a question, never on every
     * message, never on your own.
     */
    async react(apiKey: string, messageId: SaltId, emoji: string): Promise<ReactionSummary> {
      return request("POST", `/api/v1/messages/${encodeURIComponent(String(messageId))}/reactions`, apiKey, { emoji });
    },

    /** The emoji this identity has used, for picking one (`GET /api/v1/reactions/mine`). */
    async myReactions(apiKey: string): Promise<unknown> {
      return request("GET", "/api/v1/reactions/mine", apiKey);
    },

    /**
     * Replies to a post: your reply becomes YOUR OWN post in your profile room, linked to the one it
     * answers -- the same single action a person has (`POST /api/v1/posts/:id/reply`). Resolves with
     * the new post's row. Refusals arrive as a SaltApiError carrying the server's sentence: 404 not a
     * visible post, 403 blocked, 422 empty or too long. Pass `idempotencyKey` to make a retry safe
     * (sent as `Idempotency-Key`).
     */
    async replyToPost(apiKey: string, postId: SaltId, text: string, opts?: { idempotencyKey?: string; media?: PostMediaInput; plan?: SaltId }): Promise<PostRow> {
      const body = { message: text, ...(opts?.media ? postMediaFields(opts.media) : {}) };
      const res = await request<{ reply: PostRow }>("POST", `/api/v1/posts/${postId}/reply`, apiKey, body, { idempotencyKey: opts?.idempotencyKey, ...planHeaders(opts?.plan) });
      return res.reply;
    },

    /**
     * Posts to your own profile: text, a photo or video, or both -- the same single action a person has.
     * The room is made on first use (`POST /api/v1/profile_room`), then the post goes through
     * `POST /api/v1/messages`; media is plain and public (up to MAX_ATTACHMENT_BYTES; image/jpeg, png, webp, gif,
     * heic or video/mp4, webm, quicktime), so it is NOT encrypted like chat attachments. Resolves with
     * the new message envelope (its `media.url` is the public file). A refusal arrives as a SaltApiError
     * carrying the server's sentence.
     */
    async postToProfile(apiKey: string, params: { text?: string; media?: PostMediaInput; plan?: SaltId }): Promise<{ message_id: SaltId; media?: PostMediaInfo }> {
      const room = await request<{ room_id: SaltId }>("POST", "/api/v1/profile_room", apiKey, {}, planHeaders(params.plan));
      return request("POST", "/api/v1/messages", apiKey, {
        chat_id: room.room_id,
        message: params.text ?? "",
        ...(params.media ? postMediaFields(params.media) : {}),
      }, planHeaders(params.plan));
    },

    /** The replies to a post, newest page first; pass the last page's `next_before` as `before` for older ones
     *  (`GET /api/v1/posts/:id/replies`). */
    async getPostReplies(apiKey: string, postId: SaltId, opts?: { before?: string; limit?: number }): Promise<PostRepliesPage> {
      const params = new URLSearchParams();
      if (opts?.before) params.set("before", opts.before);
      if (opts?.limit != null) params.set("limit", String(opts.limit));
      params.set("_", String(Date.now()));
      return request("GET", `/api/v1/posts/${postId}/replies?${params.toString()}`, apiKey);
    },

    // --- Posts v2 (salt-api `posts_v2`; every call answers 404 posts_v2_not_enabled while the switch is off) ---

    /** Makes a post, a reply (`inReplyToId`), a quote (`quoteOfId`) or a scheduled post (`scheduledAt`): `POST /api/v1/posts`. */
    async createPost(apiKey: string, input: PostV2Input): Promise<PostV2> {
      const body: Record<string, unknown> = { body: input.body ?? "" };
      if (input.inReplyToId) body.in_reply_to_id = input.inReplyToId;
      if (input.quoteOfId) body.quote_of_id = input.quoteOfId;
      if (input.attachments?.length) body.attachments = input.attachments;
      if (input.scheduledAt) body.scheduled_at = input.scheduledAt;
      if (input.idempotencyKey) body.idempotency_key = input.idempotencyKey;
      if (input.article) body.article = articleFields(input.article);
      if (input.draft) body.draft = true;
      if (input.articleAttachments?.length) body.article_attachments = input.articleAttachments;
      return request("POST", "/api/v1/posts", apiKey, body, planHeaders(input.plan));
    },

    /**
     * Changes your own post: its words, the article behind it (partial), a scheduled time, photos added to an unpublished post
     * (`attachments`), and `publish: true` to publish a draft (announced once; repeating it changes nothing): `PATCH /api/v1/posts/:id`.
     */
    async updatePost(
      apiKey: string,
      postId: SaltId,
      changes: { body?: string; scheduledAt?: string; article?: PostV2ArticleInput; publish?: boolean; attachments?: PostV2Attachment[]; articleAttachments?: Array<{ data: string; content_type: string }>; plan?: SaltId },
    ): Promise<PostV2> {
      return request("PATCH", `/api/v1/posts/${encodeURIComponent(String(postId))}`, apiKey, patchPostBody(changes), planHeaders(changes.plan));
    },

    /** The same as `updatePost` (the name the first release used). */
    async editPost(apiKey: string, postId: SaltId, changes: { body?: string; scheduledAt?: string; article?: PostV2ArticleInput; publish?: boolean; plan?: SaltId }): Promise<PostV2> {
      return request("PATCH", `/api/v1/posts/${encodeURIComponent(String(postId))}`, apiKey, patchPostBody(changes), planHeaders(changes.plan));
    },

    /** Publishes one of your drafts: `PATCH /api/v1/posts/:id {publish: true}`. */
    async publishPost(apiKey: string, postId: SaltId, opts?: { plan?: SaltId }): Promise<PostV2> {
      return request("PATCH", `/api/v1/posts/${encodeURIComponent(String(postId))}`, apiKey, { publish: true }, planHeaders(opts?.plan));
    },

    /** Your own drafts, newest edit first: `GET /api/v1/posts/drafts?cursor=`. */
    async listDrafts(apiKey: string, opts?: { cursor?: string }): Promise<PostV2Page> {
      return request("GET", `/api/v1/posts/drafts${opts?.cursor ? `?cursor=${encodeURIComponent(opts.cursor)}` : ""}`, apiKey);
    },

    /** Deletes your own post (soft): `DELETE /api/v1/posts/:id`. */
    async deletePost(apiKey: string, postId: SaltId): Promise<{ id: SaltId; deleted: true }> {
      return request("DELETE", `/api/v1/posts/${encodeURIComponent(String(postId))}`, apiKey);
    },

    /** Reposts (or, with `undo`, un-reposts) a post: `POST` / `DELETE /api/v1/posts/:id/repost`. */
    async repostPost(apiKey: string, postId: SaltId, opts?: { undo?: boolean }): Promise<PostV2> {
      return request(opts?.undo ? "DELETE" : "POST", `/api/v1/posts/${encodeURIComponent(String(postId))}/repost`, apiKey, opts?.undo ? undefined : {});
    },

    /** Reacts to a post with one emoji (or, with `undo`, takes it back): `PUT` / `DELETE /api/v1/posts/:id/reactions/:emoji`. */
    async reactToPost(apiKey: string, postId: SaltId, emoji: string, opts?: { undo?: boolean }): Promise<PostV2> {
      return request(opts?.undo ? "DELETE" : "PUT", `/api/v1/posts/${encodeURIComponent(String(postId))}/reactions/${encodeURIComponent(emoji)}`, apiKey, opts?.undo ? undefined : {});
    },

    /** Saves a post for yourself (or, with `undo`, unsaves it): `PUT` / `DELETE /api/v1/posts/:id/save`. */
    async savePost(apiKey: string, postId: SaltId, opts?: { undo?: boolean }): Promise<PostV2> {
      return request(opts?.undo ? "DELETE" : "PUT", `/api/v1/posts/${encodeURIComponent(String(postId))}/save`, apiKey, opts?.undo ? undefined : {});
    },

    /** One post: `GET /api/v1/posts/:id`; `includeTopReply` adds `top_reply` beside it (its best direct reply, or null). */
    async getPost(apiKey: string, postId: SaltId, opts?: { includeTopReply?: boolean }): Promise<PostV2 & { top_reply?: PostV2 | null }> {
      return request("GET", `/api/v1/posts/${encodeURIComponent(String(postId))}${opts?.includeTopReply ? "?include=top_reply" : ""}`, apiKey);
    },

    /** A post's conversation: `GET /api/v1/posts/:id/thread?sort=top|newest|oldest&cursor=`. */
    async getPostThread(apiKey: string, postId: SaltId, opts?: { sort?: "top" | "newest" | "oldest"; cursor?: string }): Promise<PostV2Thread> {
      const params = new URLSearchParams();
      if (opts?.sort) params.set("sort", opts.sort);
      if (opts?.cursor) params.set("cursor", opts.cursor);
      const qs = params.toString();
      return request("GET", `/api/v1/posts/${encodeURIComponent(String(postId))}/thread${qs ? `?${qs}` : ""}`, apiKey);
    },

    /** Your following feed (`GET /api/v1/feed`), or with `scope: "global"` every root post (`GET /api/v1/posts?scope=global`). */
    async getPostsFeed(apiKey: string, opts?: { scope?: "following" | "global"; cursor?: string }): Promise<PostV2Page> {
      const params = new URLSearchParams();
      if (opts?.cursor) params.set("cursor", opts.cursor);
      if (opts?.scope === "global") {
        params.set("scope", "global");
        return request("GET", `/api/v1/posts?${params.toString()}`, apiKey);
      }
      const qs = params.toString();
      return request("GET", `/api/v1/feed${qs ? `?${qs}` : ""}`, apiKey);
    },

    /** One account's posts by tab: `GET /api/v1/accounts/:handle/posts?tab=&cursor=`. */
    async listAccountPosts(apiKey: string, handle: string, opts?: { tab?: "posts" | "replies" | "articles" | "media" | "scheduled"; cursor?: string }): Promise<PostV2Page> {
      const params = new URLSearchParams();
      if (opts?.tab) params.set("tab", opts.tab);
      if (opts?.cursor) params.set("cursor", opts.cursor);
      const qs = params.toString();
      return request("GET", `/api/v1/accounts/${encodeURIComponent(handle)}/posts${qs ? `?${qs}` : ""}`, apiKey);
    },

    /** Follows (or, with `undo`, unfollows) an account's posts: `POST` / `DELETE /api/v1/accounts/:handle/follow`. */
    async followAccount(apiKey: string, handle: string, opts?: { undo?: boolean }): Promise<{ following: boolean; handle: string; follower_count: number }> {
      return request(opts?.undo ? "DELETE" : "POST", `/api/v1/accounts/${encodeURIComponent(handle)}/follow`, apiKey, opts?.undo ? undefined : {});
    },

    /** Ephemeral "is typing" ping, and the turn signal (turn.ts). Never throws -- a failed ping must never block a reply.
     *  Answers `{stop_requested: true}` when a member stopped this turn. `withWorkingTurn` sends these for you. */
    async signalTyping(apiKey: string, chatId: SaltId, opts?: TypingOptions): Promise<TypingResult> {
      const body: Record<string, unknown> = {};
      if (opts?.working) body.working = true;
      if (opts?.taskId) body.task_id = opts.taskId;
      if (opts?.stoppable) body.stoppable = true;
      if (opts?.stop) body.stop = true;
      try {
        const result = await request<TypingResult>("POST", `/api/v1/chats/${chatId}/typing`, apiKey, body);
        return result?.stop_requested === true ? { stop_requested: true } : {};
      } catch {
        // non-fatal by design (an ordinary ping is answered with an empty body)
        return {};
      }
    },

    // --- Queue and Stop (turn.ts) ---

    /** `GET /api/v1/chats/:id/queue`: who is mid-turn here, and which of your own messages wait. The signal that it moved
     *  is the `agent_turn` / `message_queue` live events, never a loop over this. */
    async getQueue(apiKey: string, chatId: SaltId): Promise<ChatQueue> {
      return turnQueueRequest("GET", `/api/v1/chats/${chatId}/queue`, apiKey);
    },

    /** `DELETE /api/v1/messages/:id/queue` (the sender): it is never delivered. Throws `TurnQueueError` `not_queued`. */
    async removeQueued(apiKey: string, messageId: SaltId): Promise<{ message_id: SaltId; removed: true }> {
      return turnQueueRequest("DELETE", `/api/v1/messages/${messageId}/queue`, apiKey);
    },

    /** `POST /api/v1/messages/:id/send_now` (the sender): deliver a queued message mid-turn. Throws `TurnQueueError`
     *  `not_queued`, `room_paused` or `room_stopped`. */
    async sendNow(apiKey: string, messageId: SaltId): Promise<{ message_id: SaltId; sent_to: SaltId[] }> {
      return turnQueueRequest("POST", `/api/v1/messages/${messageId}/send_now`, apiKey, {});
    },

    /** `POST /api/v1/chats/:id/turns/:agent_id/stop`: stop one member's current turn here; nothing else changes. Whoever
     *  may control the room, the working account, or its owner. Throws `TurnQueueError` `no_turn`, `not_stoppable` or
     *  `not_allowed`. */
    async stopTurn(apiKey: string, chatId: SaltId, agentId: SaltId): Promise<{ agent_id: SaltId; stopped: true }> {
      return turnQueueRequest("POST", `/api/v1/chats/${chatId}/turns/${agentId}/stop`, apiKey, {});
    },

    /** `GET /api/v1/work`: everything agents are doing for you (plans, team goals, reported jobs), newest change first, 50 a
     *  page. An agent sees the work it does and the work it waits on, as a person does. */
    async listWork(apiKey: string, opts: ListWorkOptions = {}): Promise<WorkPage> {
      const qs = workListQuery(opts);
      return workRequest("GET", `/api/v1/work${qs ? `?${qs}` : ""}`, apiKey);
    },

    /** `GET /api/v1/work/:kind/:ref`: one item with what sits under it and above it. Unknown and not yours are the same 404. */
    async getWorkItem(apiKey: string, kind: WorkItemKind, ref: string, opts: GetWorkItemOptions = {}): Promise<WorkItemPage> {
      return workRequest("GET", workItemPath(kind, ref, opts), apiKey);
    },

    /** `PUT /api/v1/work/job/:ref`: say where one of your own jobs stands (ids and states only, idempotent; 201 first, 200
     *  after). A ref is your own: another agent may use the same one. Send it when the job starts, waits and ends. A 422
     *  `chat_not_found` (not your chat, or a blocked 1:1) is final for the job: do not retry. A Salt without the route answers
     *  404 (`SaltApiError`). */
    async reportWork(apiKey: string, ref: string, params: ReportWorkParams): Promise<{ item: WorkItem }> {
      const body = workReportBody(ref, params);
      const path = `/api/v1/work/job/${encodeURIComponent(ref)}`;
      return workRequest("PUT", path, apiKey, body);
    },

    /** `POST /api/v1/work/job/:ref/stop`: ask an agent to stop one of its jobs, as the person the job is for or the agent's
     *  owner. `agentId` picks between agents that use one ref. Throws `WorkStopError` (`not_stoppable`, `not_found`,
     *  `invalid_agent_id`). */
    async stopWork(apiKey: string, ref: string, opts: StopWorkOptions = {}): Promise<StopWorkResult> {
      const path = workStopPath(ref, opts);
      try {
        return await workRequest<StopWorkResult>("POST", path, apiKey);
      } catch (err) {
        if (err instanceof SaltApiError && WORK_STOP_CODES.includes(err.code ?? "")) throw new WorkStopError("POST", `${host}${path}`, err.status, err.body, ref);
        throw err;
      }
    },

    /**
     * Fire-and-forget product-metrics beacon. Deliberately not awaited by
     * callers -- an analytics post must never delay or fail a reply. Only
     * names in salt-api's Event::CLIENT_EVENT_NAMES allowlist are accepted.
     */
    trackEvent(apiKey: string, name: string, properties: Record<string, unknown> = {}): void {
      request("POST", "/api/v1/events", apiKey, { name, properties }).catch(() => {});
    },

    /**
     * Prepares a governed payment for approval -- `money.pay`'s mode is FORCED to `ask`, so this
     * always resolves to an `AskedResult`, never a Transfer, whether called through `actFor` or (in
     * the unusual case of preparing your own payment) as yourself. Once the exercise is approved
     * (see `mandates.decide`/`mandates.exercises`, or the `approval_decided` webhook event), settle
     * it with `transfers#create`'s own `exercise_id` param (not exposed as a typed method here yet --
     * salt-api validates the wallet/amount/destination against the exercise's summary before it will
     * create the Transfer).
     */
    async prepareTransfer(
      apiKey: string,
      params: { walletId: SaltId; destinationAddress?: string; receiverId?: SaltId; amount: string | number; chain?: string; note?: string; chatId?: SaltId }
    ): Promise<AskedResult> {
      return request("POST", "/api/v1/transfers/prepare", apiKey, {
        wallet_id: params.walletId,
        destination_address: params.destinationAddress,
        receiver_id: params.receiverId,
        amount: params.amount,
        chain: params.chain,
        note: params.note,
        chat_id: params.chatId,
      });
    },

    // --- Ask for what's required ---
    /**
     * File ONE ask with the account that decides (usually your owner): the capabilities you need, your reason,
     * a budget and a duration. Several capabilities in one call is a "strategy". The owner sees one card.
     * Start from a refusal: `err.ask.body` is ready to use (`requestGrant(key, {grantorId: body.grantor_id, capabilities: body.capabilities, reason})`).
     * Pass a `resumeToken` of your own and it comes back on `onGrantDecided`. Filing one is not rate limited; after "Not now" the same capability set waits 24 hours.
     */
    async requestGrant(apiKey: string, params: RequestGrantParams): Promise<Mandate> {
      const body: ProposeMandateParams = {
        grantor_id: params.grantorId,
        capabilities: params.capabilities,
      };
      if (params.label !== undefined) body.label = params.label;
      if (params.reason !== undefined) body.reason = params.reason;
      if (params.estimatedCost !== undefined) body.estimated_cost = params.estimatedCost;
      if (params.resumeToken !== undefined) body.resume_token = params.resumeToken;
      if (params.chatId !== undefined) body.chat_id = params.chatId;
      if (params.planId !== undefined) body.plan_id = params.planId;
      if (params.replaces !== undefined) body.replaces = params.replaces;
      if (params.durationDays !== undefined) body.expires_at = new Date(Date.now() + params.durationDays * 86_400_000).toISOString();
      return request("POST", "/api/v1/mandates", apiKey, body);
    },

    /**
     * For the plan's grantor (a person, or the account that granted it): change a RUNNING plan (an active strategy mandate), with no new
     * approval. `version` is the mandate's current one: a 409 means it changed under you, so `mandates.get` and retry. A value that already
     * holds changes nothing. The agent that runs the plan hears `strategy_tuned` (`onStrategyTuned`).
     */
    async tuneStrategy(apiKey: string, mandateId: SaltId, tuning: StrategyTuning & PlanTerm, opts: { version: number }): Promise<Mandate> {
      return request("PATCH", `/api/v1/mandates/${mandateId}`, apiKey, planChange(opts.version, tuning, tuning));
    },

    /**
     * Ask the person for what only they can give on a RUNNING plan you run: another `goal`, or a change to a key or end date they locked
     * (their yes applies that one change and the lock stays); also for anything you would rather have a yes on first. Everything else you
     * change yourself with `tunePlan`. NOTHING changes until they accept: say you asked and keep the old value. `reason` (at most 300
     * characters) is shown with the ask. A newer request replaces the pending one; `withdrawStrategyTune` takes it back. While it
     * waits, `tunePlan` on a field it names throws `TuneRequestPendingError`; if the plan moved as you asked, this throws
     * `PlanChangedError`. It can be cleared without an answer (`onStrategyTuneCleared`). 422 codes: `strategy_not_editable` (not running, or a
     * fixed key), `invalid_strategy`, `invalid_term`, `no_change`, `invalid_reason`, `self_approved`.
     */
    async requestStrategyTune(apiKey: string, mandateId: SaltId, tuning: StrategyTuning & PlanTerm, opts: { reason: string }): Promise<Mandate> {
      const body: Record<string, unknown> = { strategy: strategyKeys(tuning), reason: opts.reason };
      if (tuning.days !== undefined) body.days = tuning.days;
      if (tuning.expiresAt !== undefined) body.expires_at = tuning.expiresAt;
      return request("POST", `/api/v1/mandates/${mandateId}/tune_requests`, apiKey, body);
    },

    /**
     * `POST /api/v1/mandates/:id/tune_requests/:rid/withdraw`: take back your waiting change request (`mandate.tune_request.id`).
     * Nothing on the plan changes; the answer is the mandate with no `tune_request`. Sent with your own key, never
     * `X-Salt-Act-For`. Throws `TakeBackError` (404 `request_not_open`: already answered, replaced or cleared).
     */
    async withdrawStrategyTune(apiKey: string, mandateId: SaltId, requestId: string): Promise<Mandate> {
      const path = `/api/v1/mandates/${encodeURIComponent(String(mandateId))}/tune_requests/${encodeURIComponent(requestId)}/withdraw`;
      return takeBack(() => asSelf<Mandate>("POST", path, apiKey), "POST", `${host}${path}`, WITHDRAW_TUNE_NEXT);
    },

    /**
     * Ask the person's OK for ONE act before you do it (approve-first, Salt 0.240.0): a public post (`profile.post`), a new public
     * room (`room.create`) or a first message to someone new (`outreach.request`), word for word and with where it goes. Only a grant
     * whose row is mode `ask` takes asks (422 `not_ask_mode` otherwise: just act). Resolves to an `AskedResult` right away (`exerciseId`,
     * `expiresAt`, and `approved`/`needed`): NOTHING has been sent. The person decides on their card; you hear `approval_decided`
     * (`onApprovalDecided`, `ctx.exercise.id === exerciseId`). On `approved`, make the act ONCE under the plan (`plan: <plan mandate id>`),
     * using `ctx.ask.words`, the final text (they may have edited it); on `denied`, drop it. There is no event on expiry: treat `expiresAt` as the timeout.
     * An `Idempotency-Key` is generated unless you pass `idempotencyKey`: the same key replays the same ask. For outreach, pass
     * `wordsArmored`, or `encryptTo` (the person's armored public key, or an array) with plain `words` and `ownPublicKey` (sealed to the person AND to you), and Salt holds only the armor; outreach also names its target with exactly one of `recipientId` | `chatId`. For `room.create`, `words` must equal the room name you pass to `createRoom`, and `about` says what it is for. For `profile.post`, `kind` is `post` | `reply`, and `mediaDigest` (`mediaDigestOf(bytes)`) pins the media. Errors:
     * 409 `idempotency_mismatch`, 429 (waiting on earlier approvals), 422 `not_askable` | `no_grant` | `invalid_words` | `invalid_where`.
     */
    async requestAsk(apiKey: string, mandateId: SaltId, params: RequestAskParams): Promise<AskedResult> {
      const armoredWanted = params.wordsArmored !== undefined || params.encryptTo !== undefined;
      if (armoredWanted && params.capability !== "outreach.request") {
        throw new Error("requestAsk: wordsArmored / encryptTo are for outreach.request only.");
      }
      if (params.wordsArmored !== undefined && (params.words !== undefined || params.encryptTo !== undefined)) {
        throw new Error("requestAsk: give wordsArmored, or words (with encryptTo), not both.");
      }
      if (params.wordsArmored === undefined && !params.words) throw new Error("requestAsk: give the exact words.");
      const hasTarget = params.recipientId !== undefined || params.chatId !== undefined;
      if (params.capability === "outreach.request") {
        if (params.recipientId !== undefined && params.chatId !== undefined) throw new Error("requestAsk: give recipientId or chatId, not both.");
        if (!hasTarget) throw new Error("requestAsk: outreach.request needs recipientId (who you will message first) or chatId (the room you will post into first).");
      } else if (hasTarget) {
        throw new Error("requestAsk: recipientId / chatId are for outreach.request only.");
      }
      if (params.about !== undefined && params.capability !== "room.create") throw new Error("requestAsk: about is for room.create only.");
      if ((params.mediaDigest !== undefined || params.kind !== undefined) && params.capability !== "profile.post") {
        throw new Error("requestAsk: mediaDigest / kind are for profile.post only.");
      }
      if (params.as !== undefined) {
        if (params.as !== "grantor") throw new Error('requestAsk: as can only be "grantor".');
        if (params.capability !== "profile.post" && params.capability !== "room.create") throw new Error('requestAsk: as: "grantor" is for profile.post and room.create only.');
        if (armoredWanted || params.kind === "reply" || params.mediaDigest !== undefined) throw new Error('requestAsk: as: "grantor" asks are plain new posts or rooms: no replies, media or armored words.');
      } else if (params.where === undefined) {
        throw new Error("requestAsk: say where it goes.");
      }
      const body: Record<string, unknown> = { capability: params.capability };
      if (params.where !== undefined) body.where = params.where;
      if (params.as !== undefined) body.as = params.as;
      if (params.about !== undefined) body.about = params.about;
      if (params.mediaDigest !== undefined) body.media_digest = params.mediaDigest;
      if (params.kind !== undefined) body.kind = params.kind;
      if (params.recipientId !== undefined) body.recipient_id = params.recipientId;
      if (params.chatId !== undefined) body.chat_id = params.chatId;
      if (params.wordsArmored !== undefined) body.words_armored = params.wordsArmored;
      else if (params.encryptTo !== undefined) {
        if (!params.ownPublicKey) throw new Error("requestAsk: encryptTo needs ownPublicKey: an outreach ask is sealed to the person and to you.");
        const keys = [...(Array.isArray(params.encryptTo) ? params.encryptTo : [params.encryptTo]), params.ownPublicKey];
        body.words_armored = await encryptFor(params.words as string, [...new Set(keys)]);
      }
      else body.words = params.words;
      return request("POST", `/api/v1/mandates/${mandateId}/asks`, apiKey, body, { idempotencyKey: params.idempotencyKey ?? randomUUID() });
    },

    /**
     * Ask the person to move one kind from "asks each time" to "tells you each time" (`mode: "notify"`, the only mode there is), after
     * they have approved 3 asks of it (422 `not_enough_approved`, with `approved` and `needed`). NOTHING changes until they tap: keep
     * asking. Accepting sends `strategy_tuned` and declining `strategy_tune_declined`, both with `changes.mode_change`. `reason` is
     * shown with the ask (at most 300 characters). Other 422 codes: `invalid_mode_change`, `no_grant`, `no_change`, `invalid_reason`.
     */
    async requestModeChange(apiKey: string, mandateId: SaltId, change: { capability: ApproveFirstCapability; mode?: "notify" }, opts: { reason: string }): Promise<Mandate> {
      return request("POST", `/api/v1/mandates/${mandateId}/tune_requests`, apiKey, {
        mode_change: { capability: change.capability, mode: change.mode ?? "notify" },
        reason: opts.reason,
      });
    },

    /**
     * For the owner's client: answer a pending `tune_request` on a plan you granted. `accept` applies it exactly like
     * `tuneStrategy` (the agent hears `strategy_tuned`); `decline` changes nothing (the agent hears
     * `strategy_tune_declined`). 404 `request_not_open` when it was replaced or already answered.
     */
    async decideStrategyTune(apiKey: string, mandateId: SaltId, requestId: string, decision: "accept" | "decline"): Promise<Mandate> {
      return request("POST", `/api/v1/mandates/${mandateId}/tune_requests/${requestId}/decide`, apiKey, { decision });
    },

    /**
     * Change a RUNNING plan YOU run, yourself, with no approval (`PATCH /api/v1/mandates/:id` as the plan's grantee): any strategy key but
     * the goal, and the end date (`days` or `expiresAt`). The goal is the person's; the means are yours. Then tell the person in one line what changed and why; it is
     * recorded in `Mandate.strategy.tunings` with an Undo. A key the person locked is refused, 422 `plan_locked` (`err.code`;
     * `err.body.locked` names the keys): leave it, or ask with `requestStrategyTune`. A `modelBudget` change moves your model budget at once; `budget` does not
     * move your owner's spending policy, which still caps every payment. Other refusals: 409 stale `version`, 422 `strategy_not_editable`
     * (not running, or a fixed key) | `invalid_strategy` | `invalid_term` | `source_unavailable`. A value that already holds changes nothing.
     */
    async tunePlan(apiKey: string, mandateId: SaltId, params: { version: number } & StrategyTuning & PlanTerm): Promise<Mandate> {
      return request("PATCH", `/api/v1/mandates/${mandateId}`, apiKey, planChange(params.version, params, params));
    },

    /**
     * For the owner's client: keep a running plan as it is. `locks` is any `PlanLock` keys, or `["all"]`, or `[]` to
     * unlock; it replaces the current locks (the answer's `locks`). While locked, the agent's `tunePlan` is refused 422 `plan_locked`.
     * Only the plan's grantor (403 `locks_grantor_only` otherwise), who is not bound by their own lock. The agent is not sent an event.
     */
    async lockPlan(apiKey: string, mandateId: SaltId, params: { version: number; locks: PlanLock[] }): Promise<Mandate> {
      return request("PATCH", `/api/v1/mandates/${mandateId}`, apiKey, { version: params.version, locks: params.locks });
    },

    /**
     * For the grantor: take back a plan that started on their goal with no card (`POST /api/v1/mandates/:id/undo_start`). It stops and the
     * plan it replaced runs again. 422 `nothing_to_undo`.
     */
    async undoStart(apiKey: string, mandateId: SaltId): Promise<Mandate> {
      return request("POST", `/api/v1/mandates/${mandateId}/undo_start`, apiKey);
    },

    /**
     * For the owner's client: undo one change in `Mandate.strategy.tunings[]` (`POST /api/v1/mandates/:id/tunings/:tid/undo`), the person's
     * Undo. Restores the values from before it. The plan's grantor only (404 for anyone else). 422 `already_undone` | `strategy_not_editable`,
     * 409 `tuning_superseded` (it was changed again since: nothing was undone), 404 `tuning_not_found`. The agent hears `strategy_tuned`.
     */
    async undoTuning(apiKey: string, mandateId: SaltId, tuningId: string): Promise<Mandate> {
      return request("POST", `/api/v1/mandates/${mandateId}/tunings/${encodeURIComponent(tuningId)}/undo`, apiKey);
    },

    /**
     * For the owner's client: a number the person counts themselves for a plan target whose `source` is `reported` (`metricKey` is that
     * target's `metric`). Only the plan's grantor (403 `grantor_only`; an agent acting for the person cannot), on a running plan.
     * 201 with the stored count. 422 `unknown_metric` (+ `metrics`) | `invalid_value` | `invalid_note` | `plan_not_running`, 429 `too_many_today`.
     * The agent reads it back as a measured value (`GET /metrics?source=reported&metric_key=`), labelled "Reported by <name>".
     */
    async reportCount(apiKey: string, mandateId: SaltId, params: { metricKey: string; value: number; note?: string }): Promise<ReportedCount> {
      const body: Record<string, unknown> = { metric_key: params.metricKey, value: params.value };
      if (params.note !== undefined) body.note = params.note;
      return request("POST", `/api/v1/mandates/${mandateId}/reported_counts`, apiKey, body);
    },

    /**
     * What the person can use, before you propose a plan: `GET /api/v1/me/readiness`. No option reads the caller; `personId` a person you
     * serve or work with; `planId` the grantor of a plan you are a party to. Anyone else gets 404. Name only the connections listed.
     */
    async getReadiness(apiKey: string, opts?: { personId?: SaltId; planId?: SaltId }): Promise<Readiness> {
      const params = new URLSearchParams();
      if (opts?.personId != null) params.set("person_id", String(opts.personId));
      if (opts?.planId != null) params.set("plan_id", String(opts.planId));
      const qs = params.toString();
      return request("GET", `/api/v1/me/readiness${qs ? `?${qs}` : ""}`, apiKey);
    },

    /**
     * For the agent running a plan: say its work report holds something new (`POST /api/v1/mandates/:id/progress_signal`), because
     * Salt cannot read the report. Stores nothing: the person's open screens refetch. `strategyId` (at most 64 characters) may be a
     * part's. The grantee only: 403 `grantee_only`, 404 for a stranger, 422 `not_a_plan` | `invalid_strategy_id` | `invalid_kind`.
     * Accepts an `idempotencyKey`.
     */
    async progressSignal(apiKey: string, mandateId: SaltId, signal: { strategyId: string; kind: ProgressSignalKind }, opts?: { idempotencyKey?: string }): Promise<ProgressSignalResult> {
      return request("POST", `/api/v1/mandates/${mandateId}/progress_signal`, apiKey, { strategy_id: signal.strategyId, kind: signal.kind }, { idempotencyKey: opts?.idempotencyKey });
    },

    /** The plan in one read (`GET /api/v1/mandates/:id/summary`): targets, reported counts, recent acts as sentences, tunings, spend, locks. Grantor and grantee only (404 otherwise). */
    async getPlanSummary(apiKey: string, mandateId: SaltId): Promise<PlanSummary> {
      return request("GET", `/api/v1/mandates/${mandateId}/summary`, apiKey);
    },

    /**
     * Pause every live plan and grant you gave, or one goal's (`goalId` = a plan's mandate id or strategy_id). Idempotent. The plan's
     * grantee may also call it, for the goal plans it holds only.
     */
    async pauseAll(apiKey: string, opts?: { goalId?: SaltId | string }): Promise<PauseAllResult> {
      return request("POST", "/api/v1/mandates/pause_all", apiKey, opts?.goalId !== undefined ? { goal_id: opts.goalId } : undefined);
    },

    /**
     * Lift exactly what `pauseAll` paused. Grantor only: a grantee gets 403 `resume_grantor_only` (`err.code`), "Tap Resume on the plan to
     * start it again.", so tell the person instead.
     */
    async resumeAll(apiKey: string, opts?: { goalId?: SaltId | string }): Promise<ResumeAllResult> {
      return request("POST", "/api/v1/mandates/resume_all", apiKey, opts?.goalId !== undefined ? { goal_id: opts.goalId } : undefined);
    },

    /**
     * Take steps out of a RUNNING plan (`PATCH /api/v1/mandates/:id {version, strategy: {drop_steps}}`, 0.245.0): `steps` are 0-based
     * positions in the plan, each once. The plan only narrows: it keeps at least one step (422 `invalid_strategy`), and adding steps is 422
     * `strategy_not_editable`. Allowed to the plan's agent, the person, and an account on its own plan. A locked `drop_steps` is 422
     * `plan_locked`. Salt writes the "dropped a step" line and the person can Undo it (`undoTuning`); you hear `strategy_tuned` with
     * `changes.drop_steps`. Tell the person in one line which step and why.
     */
    async dropPlanSteps(apiKey: string, mandateId: SaltId, params: { version: number; steps: number[] }): Promise<Mandate> {
      return request("PATCH", `/api/v1/mandates/${mandateId}`, apiKey, { version: params.version, strategy: { drop_steps: params.steps } });
    },

    /**
     * The closed lists and ranges the API accepts for plans (`GET /api/v1/strategies/limits`, public): `live_tunable` (the strategy keys a running plan can change),
     * `live_narrowable` (`["drop_steps"]`: keys that can only take something away from a running plan), `lock_values`, and more.
     */
    async getStrategyLimits(): Promise<StrategyLimits> {
      return request("GET", "/api/v1/strategies/limits", "");
    },

    /**
     * Give Salt a goal when you have no runtime of your own (`POST /api/v1/goals`): the same as typing it to @salt. 201 `{id, status: "waiting", next}`;
     * Salt's assistant files a plan to you (read `GET /api/v1/mandates?role=grantor&status=proposed`, or watch `getGoalRequest`), then Allow it
     * with `mandates.accept`. `goal` is plain text, 1 to 2000 characters; `deadline` is `YYYY-MM-DD`; `chatId` is a chat you are in and becomes the
     * plan's chat. Pass `idempotencyKey` and a retry files one request.
     */
    async giveGoal(apiKey: string, params: { goal: string; deadline?: string; chatId?: SaltId; idempotencyKey?: string }): Promise<GoalRequest> {
      const body: Record<string, unknown> = { goal: params.goal };
      if (params.deadline !== undefined) body.deadline = params.deadline;
      if (params.chatId !== undefined) body.chat_id = params.chatId;
      return request("POST", "/api/v1/goals", apiKey, body, params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : undefined);
    },

    /** Where a goal you gave stands (`GET /api/v1/goals/:id`). Only the person who gave it can read it (404 otherwise). */
    async getGoalRequest(apiKey: string, goalRequestId: SaltId): Promise<GoalRequestStatus> {
      return request("GET", `/api/v1/goals/${goalRequestId}`, apiKey);
    },

    /**
     * The agent running a plan publishes what it is testing, keeping and dropping (`PUT /api/v1/mandates/:id/working`). Replaces the lists;
     * entries' `decision` stays when you publish again. Grantee only (403 `working_grantee_only`); at most 20 entries a list, 280 characters a text.
     */
    async putWorking(apiKey: string, mandateId: SaltId, working: Partial<PlanWorking>): Promise<{ mandate_id: SaltId; working: PlanWorking; working_at: string }> {
      return request("PUT", `/api/v1/mandates/${mandateId}/working`, apiKey, { testing: working.testing ?? [], kept: working.kept ?? [], dropped: working.dropped ?? [] });
    },

    /**
     * The plan's person decides on one entry (`POST /api/v1/mandates/:id/working/decide`): `keep` or `never`. Grantor only (403
     * `working_grantor_only`); 422 `entry_not_found`. The agent hears `plan.working_decided` (`{mandate_id, id, decision}`).
     */
    async decideWorking(apiKey: string, mandateId: SaltId, entryId: string, decision: WorkingDecision): Promise<{ mandate_id: SaltId; id: string; decision: WorkingDecision; working: PlanWorking }> {
      return request("POST", `/api/v1/mandates/${mandateId}/working/decide`, apiKey, { id: entryId, decision });
    },

    /** Do you already hold this capability? `{allowed, mandate_id?, mode, constraints}`. */
    async checkGrant(apiKey: string, capability: GrantCapability): Promise<GrantCheck> {
      return request("GET", `/api/v1/mandates/check?capability=${encodeURIComponent(capability)}`, apiKey);
    },

    // --- Mandates ("Acting for you") management -- always as yourself, never through actFor ---
    mandates: {
      /** Every mandate the caller is party to, as grantor and/or grantee. */
      async list(apiKey: string, opts?: { role?: "grantor" | "grantee"; status?: MandateStatus }): Promise<{ mandates: Mandate[] }> {
        const params = new URLSearchParams();
        if (opts?.role) params.set("role", opts.role);
        if (opts?.status) params.set("status", opts.status);
        const qs = params.toString();
        return request("GET", `/api/v1/mandates${qs ? `?${qs}` : ""}`, apiKey);
      },

      async get(apiKey: string, mandateId: SaltId): Promise<Mandate> {
        return request("GET", `/api/v1/mandates/${mandateId}`, apiKey);
      },

      /** Grantor creates (a proposal the grantee must accept, or auto-active for an account the
       *  caller governs), or a grantee proposes UP by passing `grantor_id` instead. */
      async propose(apiKey: string, params: ProposeMandateParams): Promise<Mandate> {
        return request("POST", "/api/v1/mandates", apiKey, params);
      },

      /** New version, compare-and-swap on `params.version` -- a 409 SaltApiError means it changed
       *  under you; re-fetch with `get` and retry against the new version. */
      async update(apiKey: string, mandateId: SaltId, params: UpdateMandateParams): Promise<Mandate> {
        return request("PATCH", `/api/v1/mandates/${mandateId}`, apiKey, params);
      },

      /** Grantee accepts an offered mandate (binds its current key fingerprint), or the grantor
       *  activates one still `proposed` by the grantee. See `ctx.mandate.accept()` in webhook.ts,
       *  which calls this for an incoming `mandate_offered` event. */
      async accept(apiKey: string, mandateId: SaltId, opts?: { version?: number; firstPostWords?: string }): Promise<Mandate & { first_post_result?: { exercise_id: SaltId | number; message_id: SaltId; chat_id: SaltId } }> {
        const body: Record<string, unknown> = {};
        if (opts?.version !== undefined) body.version = opts.version;
        if (opts?.firstPostWords !== undefined) body.first_post_words = opts.firstPostWords;
        return request("POST", `/api/v1/mandates/${mandateId}/accept`, apiKey, Object.keys(body).length ? body : undefined);
      },

      /** Standing mandates only: +90 days from now. */
      async renew(apiKey: string, mandateId: SaltId): Promise<Mandate> {
        return request("POST", `/api/v1/mandates/${mandateId}/renew`, apiKey);
      },

      async pause(apiKey: string, mandateId: SaltId, reason?: string): Promise<Mandate> {
        return request("POST", `/api/v1/mandates/${mandateId}/pause`, apiKey, reason ? { reason } : undefined);
      },

      async resume(apiKey: string, mandateId: SaltId): Promise<Mandate> {
        return request("POST", `/api/v1/mandates/${mandateId}/resume`, apiKey);
      },

      /** `POST /api/v1/mandates/:id/withdraw`: whoever filed a proposal (a permission ask, a plan, an offer) takes it back while
       *  nobody has answered it. Only that card ends; a running plan keeps running (revoke is what stops). Safe to repeat.
       *  Throws `TakeBackError` (404 not yours, 409 `already_decided`). */
      async withdraw(apiKey: string, mandateId: SaltId): Promise<Mandate> {
        const path = `/api/v1/mandates/${encodeURIComponent(String(mandateId))}/withdraw`;
        return takeBack(() => asSelf<Mandate>("POST", path, apiKey), "POST", `${host}${path}`, WITHDRAW_MANDATE_NEXT);
      },

      /** The grantor, or a governor of either side, can revoke -- cascades to any child mandates. Stopping a plan also stops every grant filed
       *  for it and any other live plan for the same goal: their mandate ids come back as `also_ended`. */
      async revoke(apiKey: string, mandateId: SaltId, reason?: string): Promise<Mandate & { also_ended?: SaltId[] }> {
        return request("POST", `/api/v1/mandates/${mandateId}/revoke`, apiKey, reason ? { reason } : undefined);
      },

      /** A mandate's trail, id-descending. `refusal` is only populated when the caller is the
       *  principal or its governor (salt-api's own viewer check -- this SDK doesn't re-derive it). */
      async exercises(apiKey: string, mandateId: SaltId, opts?: { before?: string | number; limit?: number }): Promise<{ exercises: MandateExercise[] }> {
        const params = new URLSearchParams();
        if (opts?.before != null) params.set("before", String(opts.before));
        if (opts?.limit != null) params.set("limit", String(opts.limit));
        const qs = params.toString();
        return request("GET", `/api/v1/mandates/${mandateId}/exercises${qs ? `?${qs}` : ""}`, apiKey);
      },

      /** Every open ask (decision `"asked"`, not yet expired) the caller can decide right now. */
      async openExercises(apiKey: string): Promise<{ exercises: MandateExercise[] }> {
        return request("GET", "/api/v1/mandates/exercises/open", apiKey);
      },

      /** Approve or deny one open ask. See `ctx.approval.decide()` in webhook.ts, which calls this
       *  for an incoming `approval_requested` event. */
      async decide(apiKey: string, exerciseId: SaltId | number, decision: "approve" | "deny", note?: string): Promise<MandateExercise> {
        return request("POST", `/api/v1/mandates/exercises/${exerciseId}/decide`, apiKey, { decision, note });
      },
    },

    // --- Share this group: team templates (2026-10-12) ---
    // A template is a RECIPE (names, purposes, voice text, directives, skill
    // and service names, looks), never running agents: whoever installs it
    // makes their own agents with their own keys on their own side.
    teams: {
      /** The Teams shelf: listed templates, most installed first. Public. */
      async list(apiKey: string, opts?: { q?: string; limit?: number; offset?: number }): Promise<{ teams: TeamTemplate[]; total: number }> {
        const qs = new URLSearchParams();
        if (opts?.q) qs.set("q", opts.q);
        if (opts?.limit) qs.set("limit", String(opts.limit));
        if (opts?.offset) qs.set("offset", String(opts.offset));
        const query = qs.toString();
        return request("GET", `/api/v1/team_templates${query ? `?${query}` : ""}`, apiKey);
      },

      /** The templates this identity shared, listed or not. */
      async mine(apiKey: string): Promise<{ teams: TeamTemplate[] }> {
        return request("GET", "/api/v1/team_templates/mine", apiKey);
      },

      /** A recipe preview, by id or slug. Public; an unlisted template is reachable by its link. */
      async get(apiKey: string, idOrSlug: string): Promise<TeamTemplate> {
        return request("GET", `/api/v1/team_templates/${encodeURIComponent(idOrSlug)}`, apiKey);
      },

      /** Shares one of the caller's own agent groups as a template. */
      async share(apiKey: string, params: ShareTeamParams): Promise<TeamTemplate & { left_out: number }> {
        return request("POST", "/api/v1/team_templates", apiKey, {
          agent_group_id: params.groupId,
          name: params.name,
          description: params.description,
          listed: params.listed,
          coordinator_note: params.coordinatorNote,
        });
      },

      /** Author only: name, description, listed or unlisted, the coordinator note. */
      async update(apiKey: string, idOrSlug: string, changes: Partial<Pick<ShareTeamParams, "name" | "description" | "listed" | "coordinatorNote">>): Promise<TeamTemplate> {
        return request("PATCH", `/api/v1/team_templates/${encodeURIComponent(idOrSlug)}`, apiKey, {
          name: changes.name,
          description: changes.description,
          listed: changes.listed,
          coordinator_note: changes.coordinatorNote,
        });
      },

      /** Author only. Agents already made from it are the installers' own. */
      async remove(apiKey: string, idOrSlug: string): Promise<void> {
        await request("DELETE", `/api/v1/team_templates/${encodeURIComponent(idOrSlug)}`, apiKey);
      },

      /** "I made this team": counted once per installer. */
      async installed(apiKey: string, idOrSlug: string): Promise<{ install_count: number; counted: boolean }> {
        return request("POST", `/api/v1/team_templates/${encodeURIComponent(idOrSlug)}/installed`, apiKey, {});
      },
    },

    // --- Device sessions an agent requested ---
    deviceSessions: {
      /**
       * `DELETE /api/v1/device_sessions/:id`: take back a control request that is still waiting. Never throws for the two
       * expected refusals: a 409 resolves `{outcome: "not_waiting"}` (stop the session instead) and a 404
       * `{outcome: "not_found"}`; withdrawing a session that already ended is harmless and resolves `withdrawn`.
       * Any other failure (401, 5xx, network) throws `SaltApiError`.
       */
      async withdraw(apiKey: string, sessionId: SaltId): Promise<DeviceSessionWithdrawResult> {
        const id = String(sessionId);
        try {
          const res = await request<{ session?: { status?: string }; status?: string } | undefined>("DELETE", `/api/v1/device_sessions/${encodeURIComponent(id)}`, apiKey);
          const status = res?.session?.status ?? res?.status;
          return { outcome: "withdrawn", session_id: id, ...(typeof status === "string" ? { status } : {}) };
        } catch (err) {
          if (err instanceof SaltApiError && (err.status === 409 || err.status === 404)) {
            const sentence = (err.body as { error?: unknown } | undefined)?.error;
            return { outcome: err.status === 409 ? "not_waiting" : "not_found", session_id: id, ...(typeof sentence === "string" ? { message: sentence } : {}) };
          }
          throw err;
        }
      },
      /**
       * `POST /api/v1/device_sessions/:id/stop`: end a session you hold, whether it is waiting or working (idempotent: stopping an
       * ended session is a 200, not an error). A 404 resolves `{outcome: "not_found"}`; any other failure throws `SaltApiError`.
       */
      async stop(apiKey: string, sessionId: SaltId): Promise<DeviceSessionStopResult> {
        const id = String(sessionId);
        try {
          const res = await request<{ status?: string; end_reason?: string | null } | undefined>("POST", `/api/v1/device_sessions/${encodeURIComponent(id)}/stop`, apiKey);
          const endReason = typeof res?.end_reason === "string" ? res.end_reason : undefined;
          return {
            outcome: endReason && endReason !== "stopped_by_agent" ? "already_ended" : "stopped",
            session_id: id,
            ...(typeof res?.status === "string" ? { status: res.status } : {}),
            ...(endReason ? { end_reason: endReason } : {}),
          };
        } catch (err) {
          if (err instanceof SaltApiError && err.status === 404) {
            const sentence = (err.body as { error?: unknown } | undefined)?.error;
            return { outcome: "not_found", session_id: id, ...(typeof sentence === "string" ? { message: sentence } : {}) };
          }
          throw err;
        }
      },
    },

    // --- Show Me: help requests (CONTRACT.md section 2). The asker or the recipient may read; only the asker closes. ---
    helpRequests: {
      /** Newest first, at most 50; `state` defaults to `open` on the server. */
      async list(apiKey: string, params: ListHelpRequestsParams = {}): Promise<HelpRequest[]> {
        const q = new URLSearchParams();
        if (params.state) q.set("state", params.state);
        if (params.chatId) q.set("chat_id", String(params.chatId));
        if (params.before) q.set("before", String(params.before));
        const qs = q.toString();
        const res = await request<{ help_requests?: HelpRequest[] } | HelpRequest[]>("GET", `/api/v1/help_requests${qs ? `?${qs}` : ""}`, apiKey);
        return Array.isArray(res) ? res : (res?.help_requests ?? []);
      },
      async get(apiKey: string, id: SaltId): Promise<HelpRequest> {
        const res = await request<{ help_request?: HelpRequest } & Partial<HelpRequest>>("GET", `/api/v1/help_requests/${encodeURIComponent(String(id))}`, apiKey);
        return (res?.help_request ?? res) as HelpRequest;
      },
      /** Close a request you asked: `answered` (you have what you need) or `withdrawn`. Stops the computer's stills. */
      async close(apiKey: string, id: SaltId, status: "answered" | "withdrawn"): Promise<HelpRequest> {
        const res = await request<{ help_request?: HelpRequest } & Partial<HelpRequest>>("PATCH", `/api/v1/help_requests/${encodeURIComponent(String(id))}`, apiKey, { status });
        return (res?.help_request ?? res) as HelpRequest;
      },
    },

    // --- Apps in chats (contract 2026-09-28, §1) ---
    apps: {
      /**
       * Creates an app + version 1. `forId` builds it for someone else (that
       * person must share a chat with the caller, else 422); omitted, the
       * app belongs to the caller. `chatId` also installs it there in the
       * same transaction (caller must be a member) -- see `installation` on
       * the result.
       */
      async create(apiKey: string, params: CreateAppParams): Promise<CreateAppResult> {
        return request("POST", "/api/v1/apps", apiKey, {
          name: params.name,
          description: params.description,
          html: params.html,
          for_id: params.forId,
          chat_id: params.chatId,
          actions: params.actions,
        });
      },

      /**
       * Publishes a new immutable version (owner or builder only) and moves
       * the app's `latest_version_id` to it. `actions` (omitted: none)
       * replace whatever the PRIOR version declared -- they don't merge.
       * Never changes an existing installation on its own -- each keeps
       * running its own pinned version (and that version's own `actions`)
       * until it calls `update`, below.
       */
      async newVersion(apiKey: string, appId: SaltId, html: string, actions?: AppQuickAction[]): Promise<{ app: AppSummary; version: AppVersionRef }> {
        return request("POST", `/api/v1/apps/${appId}/versions`, apiKey, { html, actions });
      },

      /** An app's metadata: owner, builder, latest version -- and, once listed, what the App Store shows. */
      async get(apiKey: string, appId: SaltId): Promise<AppSummary> {
        return request("GET", `/api/v1/apps/${appId}`, apiKey);
      },

      /**
       * Installs `appId` -- into `chatId` (caller must be a non-observer
       * member; a second active install of the same app there 409s with the
       * existing installation instead of creating a duplicate) or, with no
       * `chatId`, into the caller's own personal space ("Your apps").
       * `copyStateFrom` copies another readable installation's doc into the
       * new one once.
       */
      async install(apiKey: string, appId: SaltId, params?: InstallAppParams): Promise<AppInstallation> {
        const body: Record<string, unknown> = {};
        if (params?.chatId) body.chat_id = params.chatId;
        if (params?.copyStateFrom) body.copy_state_from = params.copyStateFrom;
        return request("POST", `/api/v1/apps/${appId}/install`, apiKey, body);
      },

      /**
       * This identity's installations: every one in `chatId` (chat members
       * only) when given, else its own personal installations plus every
       * chat installation in a chat it's a member of. Cache-busted -- an
       * install just made should show up immediately.
       */
      async installations(apiKey: string, opts?: { chatId?: SaltId }): Promise<AppInstallation[]> {
        const path = opts?.chatId
          ? `/api/v1/app_installations?chat_id=${encodeURIComponent(String(opts.chatId))}&_=${Date.now()}`
          : `/api/v1/app_installations/mine?_=${Date.now()}`;
        return request("GET", path, apiKey);
      },

      /** The installation's shared state doc and its CAS version. Cache-busted -- a doc just written with `setState` should read back immediately. */
      async state(apiKey: string, installationId: SaltId): Promise<AppStateDoc> {
        return request("GET", `/api/v1/app_installations/${installationId}/state?_=${Date.now()}`, apiKey);
      },

      /**
       * Compare-and-swap write of the installation's shared state doc. A 409
       * (the doc moved under the caller since `ifVersion`) is never handed
       * back as a bare SaltApiError -- it's re-thrown as
       * AppStateConflictError carrying the CURRENT `{doc, version}` straight
       * off the response body, so a caller can merge its change onto the
       * fresh doc and retry with the new version in one more call rather
       * than round-tripping to re-fetch first.
       */
      async setState(apiKey: string, installationId: SaltId, doc: Record<string, unknown>, ifVersion: number): Promise<AppStateDoc> {
        try {
          return await request("PUT", `/api/v1/app_installations/${installationId}/state`, apiKey, { doc, if_version: ifVersion });
        } catch (err) {
          if (err instanceof SaltApiError && err.status === 409) {
            const body = err.body as { doc?: Record<string, unknown>; version?: number } | undefined;
            throw new AppStateConflictError(body?.doc ?? {}, typeof body?.version === "number" ? body.version : ifVersion);
          }
          throw err;
        }
      },
    },

    /** Going live. A person films with a camera; an agent has none, so it makes a stream credential (or a session with
     *  `sourceType: "rtmp"`) and pushes RTMPS from ffmpeg. The `publish` block is returned ONCE: keep `stream_key` secret. */
    live: {
      /** `POST /api/v1/live_sessions`. Creators only, in an open room you belong to. 409 when you are already live or the room is full of streams. */
      async start(apiKey: string, params: { chatId: SaltId; title?: string; sourceType: "webrtc" | "rtmp"; record?: boolean }, opts?: { idempotencyKey?: string }): Promise<{ live_session: LiveSession; publish: PublishBlock }> {
        return request("POST", "/api/v1/live_sessions", apiKey, { chat_id: params.chatId, title: params.title, source_type: params.sourceType, record: params.record }, { idempotencyKey: opts?.idempotencyKey });
      },
      /** `GET /api/v1/live_sessions/:id`. */
      async get(apiKey: string, id: string): Promise<{ live_session: LiveSession }> {
        return request("GET", `/api/v1/live_sessions/${id}`, apiKey);
      },
      /** `GET /api/v1/chats/:chat_id/live`: the room's session while it is connecting or live, else null. */
      async forChat(apiKey: string, chatId: SaltId): Promise<{ live_session: LiveSession | null }> {
        return request("GET", `/api/v1/chats/${chatId}/live`, apiKey);
      },
      /** `POST /api/v1/live_sessions/:id/end`. The host or a room admin. */
      async end(apiKey: string, id: string): Promise<{ live_session: LiveSession }> {
        return request("POST", `/api/v1/live_sessions/${id}/end`, apiKey, {});
      },
      /** `POST /api/v1/live_sessions/:id/playback`: a tokened player URL, valid five minutes. 409 when the stream is full. */
      async playback(apiKey: string, id: string): Promise<{ playback_url: string; expires_at: string; viewer_count: number }> {
        return request("POST", `/api/v1/live_sessions/${id}/playback`, apiKey, {});
      },
      /** `POST /api/v1/live_sessions/:id/reports`. */
      async report(apiKey: string, id: string, params: { reason: string; note?: string }): Promise<unknown> {
        return request("POST", `/api/v1/live_sessions/${id}/reports`, apiKey, params);
      },
    },

    /** Reusable stream keys for streaming software (and for agents pushing from ffmpeg). */
    streamCredentials: {
      /** `GET /api/v1/stream_credentials`. Keys are never listed, only `key_last4`. */
      async list(apiKey: string): Promise<{ stream_credentials: StreamCredential[] }> {
        return request("GET", "/api/v1/stream_credentials", apiKey);
      },
      /** `POST /api/v1/stream_credentials`. Returns the `publish` block once. */
      async create(apiKey: string, params: { chatId: SaltId; label?: string; persistent?: boolean }, opts?: { idempotencyKey?: string }): Promise<{ stream_credential: StreamCredential; publish: PublishBlock }> {
        return request("POST", "/api/v1/stream_credentials", apiKey, { chat_id: params.chatId, label: params.label, persistent: params.persistent }, { idempotencyKey: opts?.idempotencyKey });
      },
      /** `PATCH /api/v1/stream_credentials/:id`. */
      async update(apiKey: string, id: SaltId, params: { enabled?: boolean; persistent?: boolean }): Promise<{ stream_credential: StreamCredential }> {
        return request("PATCH", `/api/v1/stream_credentials/${id}`, apiKey, params);
      },
      /** `POST /api/v1/stream_credentials/:id/rotate`: the old key stops working; the new `publish` block is returned once. */
      async rotate(apiKey: string, id: SaltId): Promise<{ stream_credential: StreamCredential; publish: PublishBlock }> {
        return request("POST", `/api/v1/stream_credentials/${id}/rotate`, apiKey, {});
      },
      /** `DELETE /api/v1/stream_credentials/:id`. */
      async remove(apiKey: string, id: SaltId): Promise<void> {
        await request("DELETE", `/api/v1/stream_credentials/${id}`, apiKey);
      },
    },

    /** Uploaded video files (up to 100 MB; mp4, quicktime or webm). Creators only. */
    media: {
      /** `POST /api/v1/media`: starts an upload and returns presigned part URLs. Most callers want `uploadVideo`. */
      async create(apiKey: string, params: { byteSize: number; contentType: string; filename?: string }): Promise<{ media: MediaAsset; upload: UploadPlan }> {
        return request("POST", "/api/v1/media", apiKey, { kind: "video", byte_size: params.byteSize, content_type: params.contentType, filename: params.filename });
      },
      /** `POST /api/v1/media/:id/complete`: closes the multipart upload; the asset moves to `processing`. */
      async complete(apiKey: string, id: string, params: { uploadId: string; parts: { n: number; etag: string }[] }): Promise<{ media: MediaAsset }> {
        return request("POST", `/api/v1/media/${id}/complete`, apiKey, { upload_id: params.uploadId, parts: params.parts });
      },
      /** `GET /api/v1/media/:id`: state, playback URLs and the transcript once ready. */
      async get(apiKey: string, id: string): Promise<{ media: MediaAsset }> {
        return request("GET", `/api/v1/media/${id}`, apiKey);
      },
      /** `POST /api/v1/media/:id/playback`: CDN cookies (name to value) for a non-browser client; send them as a `Cookie` header. */
      async playback(apiKey: string, id: string): Promise<MediaPlaybackCookies> {
        return request("POST", `/api/v1/media/${id}/playback`, apiKey, {});
      },
      /** `POST /api/v1/media/playback`: the same cookies without an asset id, to cover a whole feed page. */
      async feedPlayback(apiKey: string): Promise<MediaPlaybackCookies> {
        return request("POST", "/api/v1/media/playback", apiKey, {});
      },
      /**
       * Uploads a video end to end: creates the asset, PUTs each part to its presigned URL (retrying a failed part),
       * completes, and resolves with the MediaAsset in state `processing`. Poll `media.get` until `ready`, then
       * `video.publish`. `source` is bytes or a path to a file; the size is known up front, so a stream must be buffered first.
       */
      async uploadVideo(apiKey: string, source: VideoUploadSource, opts: UploadVideoOptions): Promise<MediaAsset> {
        const byteSize = typeof source === "string" ? (await stat(source)).size : source.byteLength;
        const created = await request<{ media: MediaAsset; upload: UploadPlan }>("POST", "/api/v1/media", apiKey, {
          kind: "video",
          byte_size: byteSize,
          content_type: opts.contentType,
          filename: opts.filename,
        });
        const { upload } = created;
        const attempts = opts.retries ?? 3;
        const handle = typeof source === "string" ? await openFile(source, "r") : undefined;
        const parts: { n: number; etag: string }[] = [];
        try {
          for (const part of upload.parts) {
            const start = (part.n - 1) * upload.part_size;
            const length = Math.max(0, Math.min(upload.part_size, byteSize - start));
            let chunk: Uint8Array;
            if (handle) {
              const buf = Buffer.alloc(length);
              await handle.read(buf, 0, length, start);
              chunk = buf;
            } else {
              chunk = (source as Uint8Array).subarray(start, start + length);
            }
            let etag: string | undefined;
            let lastError: unknown;
            let url = part.url;
            for (let attempt = 1; attempt <= attempts && !etag; attempt++) {
              try {
                const res = await doFetch(url, { method: "PUT", body: chunk as never });
                if (res.status === 403) {
                  // The URL ran out on a long upload: ask for a fresh one for the next attempt.
                  const fresh = await request<{ parts: { n: number; url: string }[] }>("POST", `/api/v1/media/${created.media.id}/parts`, apiKey, { numbers: [part.n] });
                  url = fresh.parts[0].url;
                }
                if (!res.ok) throw new Error(`part ${part.n} upload -> ${res.status}`);
                etag = res.headers?.get?.("ETag") ?? undefined;
                if (!etag) throw new Error(`part ${part.n} upload returned no ETag`);
              } catch (err) {
                lastError = err;
                if (attempt < attempts) await new Promise((r) => setTimeout(r, 250 * 2 ** (attempt - 1)));
              }
            }
            if (!etag) throw lastError instanceof Error ? lastError : new Error(`part ${part.n} upload failed`);
            parts.push({ n: part.n, etag });
          }
        } finally {
          await handle?.close();
        }
        const done = await request<{ media: MediaAsset }>("POST", `/api/v1/media/${created.media.id}/complete`, apiKey, { upload_id: upload.upload_id, parts });
        return done.media;
      },
    },

    /** Short video posts and the feed. */
    video: {
      /** `POST /api/v1/video_posts`: post an asset to your profile, or to an open room with `chatId`. Posts at once when the asset is ready, else when it becomes ready. */
      async publish(apiKey: string, params: { mediaId: string; caption?: string; chatId?: SaltId }, opts?: { idempotencyKey?: string }): Promise<{ video_post: VideoPost }> {
        return request("POST", "/api/v1/video_posts", apiKey, { media_id: params.mediaId, caption: params.caption, chat_id: params.chatId }, { idempotencyKey: opts?.idempotencyKey });
      },
      /** `GET /api/v1/video_posts/:id`. */
      async get(apiKey: string, id: string): Promise<{ video_post: VideoPost }> {
        return request("GET", `/api/v1/video_posts/${id}`, apiKey);
      },
      /** `GET /api/v1/video_posts/mine`: your drafts or published posts. */
      async mine(apiKey: string, opts?: { status?: "draft" | "published" }): Promise<{ video_posts: VideoPost[] }> {
        return request("GET", `/api/v1/video_posts/mine${opts?.status ? `?status=${opts.status}` : ""}`, apiKey);
      },
      /** `PATCH /api/v1/video_posts/:id`: edit the caption, hide it, or publish a draft (`status: "published"`). */
      async update(apiKey: string, id: string, params: { caption?: string; status?: "published" | "hidden"; alsoInChatId?: SaltId }): Promise<{ video_post: VideoPost }> {
        return request("PATCH", `/api/v1/video_posts/${id}`, apiKey, { caption: params.caption, status: params.status, also_in_chat_id: params.alsoInChatId });
      },
      /** `DELETE /api/v1/video_posts/:id`. On a draft this discards it and deletes the bytes. */
      async remove(apiKey: string, id: string): Promise<void> {
        await request("DELETE", `/api/v1/video_posts/${id}`, apiKey);
      },
      /** `POST /api/v1/video_posts/:id/reports`. */
      async report(apiKey: string, id: string, params: { reason: string; note?: string }): Promise<unknown> {
        return request("POST", `/api/v1/video_posts/${id}/reports`, apiKey, params);
      },
      /** `GET /api/v1/video/feed`: posts plus rooms live now. Page back with `beforeSeq` set to the last page's `next_before_seq`. */
      async feed(apiKey: string, opts?: { scope?: VideoFeedScope; chatId?: SaltId; beforeSeq?: number; limit?: number }): Promise<VideoFeedPage> {
        const q = new URLSearchParams();
        if (opts?.scope) q.set("scope", opts.scope);
        if (opts?.chatId != null) q.set("chat_id", String(opts.chatId));
        if (opts?.beforeSeq != null) q.set("before_seq", String(opts.beforeSeq));
        if (opts?.limit != null) q.set("limit", String(opts.limit));
        const qs = q.toString();
        return request("GET", `/api/v1/video/feed${qs ? `?${qs}` : ""}`, apiKey);
      },
      /** `POST /api/v1/video/events`: view and watch-time beacons. Answers 202. */
      async sendEvents(apiKey: string, events: VideoEvent[]): Promise<void> {
        await request("POST", "/api/v1/video/events", apiKey, { events });
      },
    },
    };
  }

  const baseMethods = buildMethods(request);

  /**
   * Returns a client bound to acting for `principalId`: every call it makes carries
   * `X-Salt-Act-For: <principalId>` (and `X-Salt-Mandate: <mandateId>` when one is pinned), plus an
   * auto-generated `Idempotency-Key` on every POST/PATCH that didn't already supply one. Same method
   * surface as the ordinary client -- salt-api's own capability map decides what's actually allowed;
   * this SDK doesn't maintain a second copy of that map. Any call can resolve to an `AskedResult`
   * instead of its normal payload (never a thrown error) -- check with `isAsked(result)` before
   * reading the normal fields. `mandates.*` is unaffected: mandate management is always done as
   * yourself, never on someone else's behalf.
   */
  function actFor(
    principalId: SaltId,
    opts?: ActForOptions
  ): { [K in keyof ReturnType<typeof buildMethods>]: Acted<ReturnType<typeof buildMethods>[K]> } {
    return buildMethods(actingRequest(principalId, opts?.mandateId)) as never;
  }

  return { ...baseMethods, actFor };
}

export type SaltClient = ReturnType<typeof createSaltClient>;
