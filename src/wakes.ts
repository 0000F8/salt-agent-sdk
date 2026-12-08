// M3 (Salt docs WAKES.md, EFFECTS.md, ROOM_CONTROL.md): wakes, the outward-effect record and room control, the agent side.
// Same doors a person has; the rule is the role (creator, woken member, room member), never the species.
import type { SaltId } from "./ids.js";

type Req = <T>(method: string, path: string, apiKey: string, body?: unknown, opts?: { extraHeaders?: Record<string, string>; idempotencyKey?: string }) => Promise<T>;

// --- wakes -----------------------------------------------------------------

export type WakeStatus = "active" | "suspended" | "cancelled" | "completed";

/** The clock form of `repeat_rule` (G28): the next fire is the next matching local wall-clock time in the IANA zone `tz`. `days` omitted means daily. No cron syntax. */
export interface WakeClockRule {
  /** "HH:MM", 24-hour. */
  time: string;
  /** Lowercase three-letter weekdays: "mon" ... "sun". */
  days?: Array<"mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun">;
  /** IANA zone, e.g. "Europe/Berlin". */
  tz: string;
}

/** `POST /api/v1/wakes`. Give `fireAt` (ISO date-time) or `inSeconds`. `repeatEverySeconds` is at least 60; Salt arms the next occurrence itself. */
export interface CreateWakeParams {
  chatId: SaltId;
  /** The member to wake. */
  agentId: SaltId;
  fireAt?: string;
  inSeconds?: number;
  repeatEverySeconds?: number;
  /** Repeat at a clock time in a named zone instead of every N seconds; sent as `repeat_rule: {clock: {...}}`. Give this or `repeatEverySeconds`, not both. */
  repeatClock?: WakeClockRule;
  /** Ciphertext sealed to the woken agent's public key; Salt never reads it. */
  sealedPayload?: string;
  workId?: string;
  supersededWorkId?: string;
}

export interface ListWakesParams {
  chatId?: SaltId;
  agentId?: SaltId;
  status?: WakeStatus;
  /** "occurrences" adds each wake's occurrences and their last delivery attempts. */
  include?: "occurrences";
}

export interface WakeMeta {
  due_and_eligible?: number;
  missed?: number;
  late_fire?: number;
  future_armed?: number;
  skipped_while_paused?: number;
  pending?: number;
  [k: string]: unknown;
}

export interface Wake {
  id: SaltId;
  /** Null for a clock repeat. */
  repeat_every_seconds?: number | null;
  /** `{clock: {time, days?, tz}}` for a clock repeat (G28), else null. */
  repeat_rule?: { clock: WakeClockRule } | null;
  [k: string]: unknown;
}

/**
 * The envelope a hosted or socket agent receives when a wake fires (`type: "wake"`). Dedupe on `idempotency_key`
 * (`wake:<wake_id>:<occurrence_seq>`), never on `delivery_id`: that one is fresh for every delivery attempt.
 */
export interface WakeEnvelope {
  type: "wake";
  wake_id: SaltId;
  occurrence_seq: number;
  chat_id: SaltId;
  agent_id: SaltId;
  fire_at: string;
  idempotency_key: string;
  delivery_id: string;
  work_id: string | null;
  sealed_payload: string | null;
  chat: { id: SaltId; readers: unknown };
  [k: string]: unknown;
}

/** Reads a wake envelope body as Salt sends it (docs/WAKES.md). Throws when it is not one. */
export function parseWakeEnvelope(body: unknown): WakeEnvelope {
  const b = body as Record<string, any> | null;
  if (!b || typeof b !== "object" || b.type !== "wake") throw new Error("Not a wake envelope.");
  const chat = b.chat && typeof b.chat === "object" ? b.chat : { id: b.chat_id, readers: undefined };
  return {
    ...b,
    type: "wake",
    wake_id: b.wake_id,
    occurrence_seq: Number(b.occurrence_seq),
    chat_id: b.chat_id,
    agent_id: b.agent_id,
    fire_at: b.fire_at,
    idempotency_key: b.idempotency_key,
    delivery_id: b.delivery_id,
    work_id: b.work_id ?? null,
    sealed_payload: b.sealed_payload ?? null,
    chat,
  };
}

export function buildWakes(request: Req) {
  return {
    /** `POST /api/v1/wakes`: wake a member of a room at a time, once or repeating. */
    async create(apiKey: string, p: CreateWakeParams): Promise<{ wake: Wake } & Record<string, unknown>> {
      const body: Record<string, unknown> = { chat_id: p.chatId, agent_id: p.agentId };
      if (p.fireAt !== undefined) body.fire_at = p.fireAt;
      if (p.inSeconds !== undefined) body.in_seconds = p.inSeconds;
      if (p.repeatEverySeconds !== undefined) body.repeat_every_seconds = p.repeatEverySeconds;
      if (p.repeatClock !== undefined) body.repeat_rule = { clock: p.repeatClock };
      if (p.sealedPayload !== undefined) body.sealed_payload = p.sealedPayload;
      if (p.workId !== undefined) body.work_id = p.workId;
      if (p.supersededWorkId !== undefined) body.superseded_work_id = p.supersededWorkId;
      return request("POST", "/api/v1/wakes", apiKey, body);
    },
    /** `GET /api/v1/wakes`: `{wakes, meta}`; `meta` carries the counters (due_and_eligible, missed, late_fire, future_armed, skipped_while_paused, pending). */
    async list(apiKey: string, p?: ListWakesParams): Promise<{ wakes: Wake[]; meta: WakeMeta }> {
      const q = new URLSearchParams();
      if (p?.chatId !== undefined) q.set("chat_id", String(p.chatId));
      if (p?.agentId !== undefined) q.set("agent_id", String(p.agentId));
      if (p?.status !== undefined) q.set("status", p.status);
      if (p?.include !== undefined) q.set("include", p.include);
      const qs = q.toString();
      return request("GET", `/api/v1/wakes${qs ? `?${qs}` : ""}`, apiKey);
    },
    /** `GET /api/v1/wakes/:id`: one wake with its occurrences. */
    async get(apiKey: string, id: SaltId): Promise<Wake> {
      return request("GET", `/api/v1/wakes/${id}`, apiKey);
    },
    /** `DELETE /api/v1/wakes/:id`: cancel a wake. Idempotent. */
    async cancel(apiKey: string, id: SaltId): Promise<unknown> {
      return request("DELETE", `/api/v1/wakes/${id}`, apiKey);
    },
  };
}

// --- effects ---------------------------------------------------------------

export interface RecordEffectParams {
  chatId: SaltId;
  /** Chat-scoped key (at most 200 chars); `salt:` is reserved for Salt-executed effects. */
  effectKey: string;
  channel: string;
  kind: string;
  /** "intent" (default, say you are about to) or "reported" (say you did). */
  state?: "intent" | "reported";
  intentCt?: string;
  claimedRef?: string;
}

export interface ListEffectsParams {
  chatId: SaltId;
  state?: string;
  path?: string;
  /** "adjudication" lists the unknown effects waiting on a decision. */
  queue?: "adjudication";
  before?: string;
  limit?: number;
}

export interface AdjudicateEffectParams {
  /** `resend` is a new attempt under a NEW key (`resendKey`); `no_resend` closes it. */
  outcome: "resend" | "no_resend";
  resendKey?: string;
  /** At most 1000 characters. */
  note?: string;
}

/** Every state an effect row can be in. `refused` is server-assigned: an upstream definite refusal after dispatch (MCP/SES 4xx, chain rejection before broadcast), kept as the record, never retried, never an adjudication item. Re-send is a new `effect_key`. */
export const EFFECT_STATES = ["intent", "reported", "unreported", "unknown", "sent", "verified", "unverifiable", "refused"] as const;
export type EffectState = (typeof EFFECT_STATES)[number];

/** Replaying an `effect_key` whose row is `refused` answers `422 {code: "effect_refused"}`; re-send under a new key. */
export const EFFECT_REFUSED_CODE = "effect_refused";

export interface Effect {
  id: SaltId;
  state?: EffectState | string;
  [k: string]: unknown;
}

/** True when `err` is the `422 effect_refused` answer to a replayed key whose row is `refused`. */
export function isEffectRefused(err: unknown): boolean {
  const e = err as { status?: number; code?: string } | null;
  return !!e && e.status === 422 && e.code === EFFECT_REFUSED_CODE;
}

export function buildEffects(request: Req) {
  return {
    /** `POST /api/v1/effects`: record an outward effect you did yourself (path `agent_direct`: recorded, not enforced; reported, not verified). */
    async record(apiKey: string, p: RecordEffectParams): Promise<Effect> {
      const body: Record<string, unknown> = { chat_id: p.chatId, effect_key: p.effectKey, channel: p.channel, kind: p.kind };
      if (p.state !== undefined) body.state = p.state;
      if (p.intentCt !== undefined) body.intent_ct = p.intentCt;
      if (p.claimedRef !== undefined) body.claimed_ref = p.claimedRef;
      return request("POST", "/api/v1/effects", apiKey, body);
    },
    /** `GET /api/v1/effects?chat_id=`: a chat's outward effects, newest first. */
    async list(apiKey: string, p: ListEffectsParams): Promise<Record<string, unknown>> {
      const q = new URLSearchParams({ chat_id: String(p.chatId) });
      if (p.state !== undefined) q.set("state", p.state);
      if (p.path !== undefined) q.set("path", p.path);
      if (p.queue !== undefined) q.set("queue", p.queue);
      if (p.before !== undefined) q.set("before", p.before);
      if (p.limit !== undefined) q.set("limit", String(p.limit));
      return request("GET", `/api/v1/effects?${q.toString()}`, apiKey);
    },
    /** `GET /api/v1/effects/:id`. */
    async get(apiKey: string, id: SaltId): Promise<Effect> {
      return request("GET", `/api/v1/effects/${id}`, apiKey);
    },
    /** `POST /api/v1/effects/:id/adjudicate`: record the named reader's decision on an unknown effect. */
    async adjudicate(apiKey: string, id: SaltId, p: AdjudicateEffectParams): Promise<Effect> {
      const body: Record<string, unknown> = { outcome: p.outcome };
      if (p.resendKey !== undefined) body.resend_key = p.resendKey;
      if (p.note !== undefined) body.note = p.note;
      return request("POST", `/api/v1/effects/${id}/adjudicate`, apiKey, body);
    },
  };
}

// --- room control ----------------------------------------------------------

/** A room is a chat or a team (`agent_groups`); the two rows are one room, a control on either changes both. */
export type RoomKind = "chat" | "team";

export interface RoomControlUpdate {
  /** Optional, user-set caps; raisable at any time. `null` clears them. Omitting `wake_horizon_days` keeps it, `null` clears it. */
  budgetConfig?: Record<string, unknown> | null;
  /** The roster that may be woken without an @mention; empty is mention-only. */
  wakeAcl?: SaltId[];
}

function controlBase(kind: RoomKind, id: SaltId): string {
  return kind === "team" ? `/api/v1/agent_groups/${id}/control` : `/api/v1/chats/${id}/control`;
}

export function buildRoomControl(request: Req) {
  return {
    /** `GET .../control`: status, caps, meters, `wake_acl`, `viewer`, the per-agent enforcement labels and `held_messages: {total, by_agent}` (messages held while the room is paused; delivered on resume, dropped on stop). */
    async get(apiKey: string, kind: RoomKind, id: SaltId): Promise<Record<string, unknown>> {
      return request("GET", controlBase(kind, id), apiKey);
    },
    /** `PATCH .../control {budget_config?, wake_acl?}`. */
    async update(apiKey: string, kind: RoomKind, id: SaltId, p: RoomControlUpdate): Promise<Record<string, unknown>> {
      const body: Record<string, unknown> = {};
      if (p.budgetConfig !== undefined) body.budget_config = p.budgetConfig;
      if (p.wakeAcl !== undefined) body.wake_acl = p.wakeAcl;
      return request("PATCH", controlBase(kind, id), apiKey, body);
    },
    /** `POST .../control/pause`: suspends wakes and refuses new dispatch for THIS room. Posting a message is never refused: a message posted while paused is held and delivered to the agent(s) on resume, once each, in order (stop drops it). */
    async pause(apiKey: string, kind: RoomKind, id: SaltId): Promise<Record<string, unknown>> {
      return request("POST", `${controlBase(kind, id)}/pause`, apiKey);
    },
    /** `POST .../control/resume`: re-arms repeating wakes at the next future fire time. */
    async resume(apiKey: string, kind: RoomKind, id: SaltId): Promise<Record<string, unknown>> {
      return request("POST", `${controlBase(kind, id)}/resume`, apiKey);
    },
    /** `POST .../control/stop`: pause plus terminal cancel of occurrences and in-flight work Salt can name. */
    async stop(apiKey: string, kind: RoomKind, id: SaltId): Promise<Record<string, unknown>> {
      return request("POST", `${controlBase(kind, id)}/stop`, apiKey);
    },
    /** `POST .../control/steer {agent_id}`: one turn for that agent while the room is paused. */
    async steer(apiKey: string, kind: RoomKind, id: SaltId, agentId: SaltId): Promise<Record<string, unknown>> {
      return request("POST", `${controlBase(kind, id)}/steer`, apiKey, { agent_id: agentId });
    },
    /** `PATCH /api/v1/chats/:id {state_folder_id}` (G50): the room's state folder, readable on the chat session as `state_folder_id`; `null` clears it. Any non-observer seat. */
    async setStateFolder(apiKey: string, chatId: SaltId, folderId: SaltId | null): Promise<Record<string, unknown>> {
      return request("PATCH", `/api/v1/chats/${chatId}`, apiKey, { state_folder_id: folderId });
    },
    /** `GET /api/v1/chats/:id/delegations?before=&limit=`: the delegation trail per message (ids and the trail only), newest first; any seat, observers included. `next_before` pages. */
    async listChatDelegations(apiKey: string, chatId: SaltId, p: { before?: string; limit?: number } = {}): Promise<{ chat_id: SaltId; delegations: Array<{ message_id: SaltId; sender_id: SaltId; created_at: string; delegations: unknown[] }>; next_before: string | null }> {
      const q = new URLSearchParams();
      if (p.before) q.set("before", p.before);
      if (p.limit != null) q.set("limit", String(p.limit));
      const qs = q.toString();
      return request("GET", `/api/v1/chats/${chatId}/delegations${qs ? `?${qs}` : ""}`, apiKey);
    },
    /** `PATCH /api/v1/chats/:id {media_daily_quota}`: the chat's daily upload quota, a whole number of 1 or more; `null` returns to the default. */
    async setMediaDailyQuota(apiKey: string, chatId: SaltId, quota: number | null): Promise<Record<string, unknown>> {
      return request("PATCH", `/api/v1/chats/${chatId}`, apiKey, { media_daily_quota: quota });
    },
  };
}
