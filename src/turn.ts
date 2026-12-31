// Queue and Stop (salt-api TurnQueue): a turn is the account's own working ping (`POST /api/v1/chats/:id/typing`).
// While it runs, a message sent to this account with `queue: true` waits; `stop: true` ends the turn and releases it.
// A turn pinged with `stoppable: true` can be stopped by a member: the next ping answers `{stop_requested: true}` and a
// signed `stop_turn` envelope arrives on the agent's own rail. Salt cannot halt a process: stopping is cooperative.

import { randomUUID } from "node:crypto";
import { SaltApiError } from "./apiError.js";
import type { SaltId } from "./ids.js";

/** How often a running turn pings. */
const TURN_PING_MS = 2500;

/** A member stopped this turn. The `reason` of a stopped turn's `AbortSignal`, and what a call answered 409
 *  `turn_stopped` throws. Never retry: end the turn and say nothing more in it. */
export class TurnStoppedError extends SaltApiError {
  constructor(method = "POST", url = "turn", body: unknown = { error: "A member stopped this turn.", code: "turn_stopped" }) {
    super(method, url, 409, body);
    this.name = "TurnStoppedError";
  }
}

/** The codes of `GET .../queue`, `DELETE /messages/:id/queue`, `POST .../send_now` and `POST .../stop`. */
export const TURN_QUEUE_REASONS = ["not_queued", "room_paused", "room_stopped", "no_turn", "not_stoppable", "not_allowed", "not_found"] as const;
export type TurnQueueReason = (typeof TURN_QUEUE_REASONS)[number];

/** A refused queue or stop call; `reason` is the server's `code`. */
export class TurnQueueError extends SaltApiError {
  reason: TurnQueueReason;
  constructor(method: string, url: string, status: number, body: unknown, reason: TurnQueueReason) {
    super(method, url, status, body);
    this.name = "TurnQueueError";
    this.reason = reason;
  }
}

/** One (message, recipient) of the CALLER's own messages still waiting. */
export interface QueuedItem {
  message_id: SaltId;
  agent_id: SaltId;
  queued_at: string;
  /** Delivered no later than this, whatever the turn says. */
  releases_by: string;
}

export interface WorkingMember {
  agent_id: SaltId;
  since: string;
  expires_at: string;
  /** The runtime acts on `stop_turn`. */
  stoppable: boolean;
  /** The caller may stop it. */
  can_stop: boolean;
}

/** `GET /api/v1/chats/:id/queue`. */
export interface ChatQueue {
  items: QueuedItem[];
  working: WorkingMember[];
}

export interface TypingOptions {
  /** This ping is a turn (an agent's ping already is one; other accounts need this). */
  working?: boolean;
  /** The same for a whole turn, new for the next. */
  taskId?: string;
  /** Members may stop this turn. Only send it if you act on a stop. */
  stoppable?: boolean;
  /** The turn is over. */
  stop?: boolean;
}

export interface TypingResult {
  stop_requested?: boolean;
}

export interface TurnInfo {
  taskId: string;
  /** Aborts, with a `TurnStoppedError` as its reason, when a member stops the turn. */
  signal: AbortSignal;
}

export interface WorkingTurnOptions {
  /** Offer members a Stop button. Off by default: turn it on only if the work watches `signal` (or `onStop`). */
  stoppable?: boolean;
  /** Default: a fresh uuid. Ignored when a turn of this agent is already running in this chat (this work joins it). */
  taskId?: string;
  /** Called once if a member stops the turn. */
  onStop?: (reason: TurnStoppedError) => void;
}

interface TypingClient {
  signalTyping(apiKey: string, chatId: SaltId, opts?: TypingOptions): Promise<TypingResult | void>;
}

interface RunningTurn {
  taskId: string;
  stoppable: boolean;
  controller: AbortController;
  holders: number;
  timer?: ReturnType<typeof setInterval>;
  pending: Set<Promise<void>>;
}

// Salt keeps ONE turn per (chat, account), so overlapping work of one agent in one chat shares one task_id, and only
// the last of it to finish says `stop: true`. Process-wide, so a `stop_turn` envelope reaches turns started anywhere.
const running = new Map<string, RunningTurn>();
const keyOf = (agentId: SaltId, chatId: SaltId) => `${String(agentId)}|${String(chatId)}`.toLowerCase();

function abortTurn(key: string, turn: RunningTurn): void {
  if (running.get(key) === turn) running.delete(key); // later work starts a new turn
  clearInterval(turn.timer);
  if (!turn.controller.signal.aborted) turn.controller.abort(new TurnStoppedError());
}

/** Aborts this agent's running turn in this chat (only if it is `taskId`, when given). True when one was aborted. */
export function stopRunningTurn(agentId: SaltId, chatId: SaltId, taskId?: string): boolean {
  const key = keyOf(agentId, chatId);
  const turn = running.get(key);
  if (!turn || (taskId && turn.taskId !== taskId)) return false;
  abortTurn(key, turn);
  return true;
}

/**
 * Runs `fn` as one turn: pings while it runs, and says `stop: true` once it ends (returned, threw or stopped), so
 * queued messages are delivered. The dispatcher wraps its handlers in this already; use it for work you start
 * yourself (a wake, a background job).
 */
export async function withWorkingTurn<T>(
  client: TypingClient,
  agent: { apiKey: string; saltAppId: SaltId },
  chatId: SaltId,
  fn: (turn: TurnInfo) => T | Promise<T>,
  opts: WorkingTurnOptions = {}
): Promise<T> {
  const key = keyOf(agent.saltAppId, chatId);
  let turn = running.get(key);
  const started = !turn;
  if (!turn) {
    turn = { taskId: opts.taskId || randomUUID(), stoppable: false, controller: new AbortController(), holders: 0, pending: new Set() };
    running.set(key, turn);
  }
  const current = turn;
  current.holders += 1;
  if (opts.stoppable) current.stoppable = true;

  // A failed ping never reaches the work.
  const send = async (extra: TypingOptions): Promise<void> => {
    try {
      const result = await client.signalTyping(agent.apiKey, chatId, { working: true, taskId: current.taskId, ...extra });
      if (result && result.stop_requested) abortTurn(key, current);
    } catch {
      // non-fatal by design
    }
  };
  const ping = () => {
    const sent: Promise<void> = send(current.stoppable ? { stoppable: true } : {}).finally(() => current.pending.delete(sent));
    current.pending.add(sent);
  };

  const onStop = () => {
    try {
      opts.onStop?.(current.controller.signal.reason as TurnStoppedError);
    } catch {
      // the caller's callback must not break the stop
    }
  };
  if (current.controller.signal.aborted) onStop();
  else current.controller.signal.addEventListener("abort", onStop, { once: true });

  if (started) {
    ping();
    current.timer = setInterval(ping, TURN_PING_MS);
  }
  try {
    return await fn({ taskId: current.taskId, signal: current.controller.signal });
  } finally {
    current.controller.signal.removeEventListener("abort", onStop);
    current.holders -= 1;
    if (current.holders === 0) {
      clearInterval(current.timer);
      if (running.get(key) === current) running.delete(key);
      // A ping still on the wire would start the turn again if it landed after the stop.
      await Promise.all([...current.pending]);
      await send({ stop: true });
    }
  }
}

// --- Live events ------------------------------------------------------------------------------------------------------

/** The `agent_turn` live event: someone's turn in `chatId` started, changed or ended. Refetch `client.getQueue`. */
export interface AgentTurnChangedContext {
  type: "agent_turn";
  action: "created" | "updated" | "removed";
  chatId: SaltId;
  agentId: SaltId;
  stoppable: boolean;
  /** True when it ended because a member stopped it. */
  stopped: boolean;
  at: string | null;
}

/** The `message_queue` live event, heard by the sender only: a message of yours was queued or left the queue. */
export interface MessageQueueChangedContext {
  type: "message_queue";
  action: "created" | "removed";
  messageId: SaltId;
  chatId: SaltId;
  agentId: SaltId;
  reason: "queued" | "released" | "removed" | "dropped";
  at: string | null;
}

function liveFrame(message: unknown, topic: string): { action: string; id: string; data: Record<string, unknown>; at: string | null } | null {
  if (!message || typeof message !== "object") return null;
  const m = message as Record<string, unknown>;
  if (m.type !== "live" || m.topic !== topic) return null;
  if (typeof m.id !== "string" || m.id === "" || typeof m.action !== "string" || !m.data || typeof m.data !== "object") return null;
  return { action: m.action, id: m.id, data: m.data as Record<string, unknown>, at: typeof m.at === "string" ? m.at : null };
}

export function parseAgentTurnLive(message: unknown): AgentTurnChangedContext | null {
  const f = liveFrame(message, "agent_turn");
  if (!f || typeof f.data.agent_id !== "string") return null;
  return {
    type: "agent_turn",
    action: f.action as AgentTurnChangedContext["action"],
    chatId: f.id,
    agentId: f.data.agent_id,
    stoppable: f.data.stoppable === true,
    stopped: f.data.stopped === true,
    at: f.at,
  };
}

export function parseMessageQueueLive(message: unknown): MessageQueueChangedContext | null {
  const f = liveFrame(message, "message_queue");
  if (!f || typeof f.data.chat_id !== "string" || typeof f.data.agent_id !== "string") return null;
  return {
    type: "message_queue",
    action: f.action as MessageQueueChangedContext["action"],
    messageId: f.id,
    chatId: f.data.chat_id,
    agentId: f.data.agent_id,
    reason: f.data.reason as MessageQueueChangedContext["reason"],
    at: f.at,
  };
}
