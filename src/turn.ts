// Queue and Stop (salt-api TurnQueue): a turn is the account's own working ping (`POST /api/v1/chats/:id/typing`).
// While it runs, a message sent to this account with `queue: true` waits; `stop: true` ends the turn and releases it.
// A turn pinged with `stoppable: true` can be stopped by a member: the next ping answers `{stop_requested: true}` and a
// signed `stop_turn` envelope arrives on the agent's own rail. Salt cannot halt a process: stopping is cooperative.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { SaltApiError } from "./apiError.js";
import type { SaltId } from "./ids.js";

/** How often a running turn pings. */
const TURN_PING_MS = 2500;
/** How long a stopped turn whose work has not returned keeps pinging. Salt shows it as stopping for at most 3 minutes
 *  from the Stop; a ping after that would start the turn again. */
const STOPPING_PING_MAX_MS = 170_000;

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

/** A turn a member stopped whose work is still ending (Salt 0.297.2). Nothing is queued for it. */
export interface StoppingMember {
  agent_id: SaltId;
  /** When it was stopped. */
  since: string;
  expires_at: string;
}

/** `GET /api/v1/chats/:id/queue`. */
export interface ChatQueue {
  items: QueuedItem[];
  working: WorkingMember[];
  stopping: StoppingMember[];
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
  /** Waits on a person's answer now open inside this turn. */
  waiting: number;
  pinging: boolean;
  timer?: ReturnType<typeof setInterval>;
  stoppingTimer?: ReturnType<typeof setTimeout>;
  pending: Set<Promise<void>>;
  /** The `stop: true` on the wire, if any: a later ping goes after it. */
  stopping?: Promise<void>;
  send: (extra: TypingOptions) => Promise<void>;
}

// Salt keeps ONE turn per (chat, account), so overlapping work of one agent in one chat shares one task_id, and only
// the last of it to finish says `stop: true`. Process-wide, so a `stop_turn` envelope reaches turns started anywhere.
const running = new Map<string, RunningTurn>();
const keyOf = (agentId: SaltId, chatId: SaltId) => `${String(agentId)}|${String(chatId)}`.toLowerCase();

// The turns the running code is inside, so a wait deep in a handler (ask, a delegation) finds them.
const inTurn = new AsyncLocalStorage<RunningTurn[]>();

function ping(turn: RunningTurn): void {
  const go = () => (turn.pinging ? turn.send(turn.stoppable ? { stoppable: true } : {}) : undefined);
  const sent: Promise<void> = Promise.resolve(turn.stopping ? turn.stopping.then(go) : go()).finally(() => turn.pending.delete(sent));
  turn.pending.add(sent);
}

function startPinging(turn: RunningTurn): void {
  turn.pinging = true;
  ping(turn);
  turn.timer = setInterval(() => ping(turn), TURN_PING_MS);
}

/** Says the turn is over, after every ping already on the wire (one landing later would start it again). */
function sendStop(turn: RunningTurn): Promise<void> {
  turn.pinging = false;
  clearInterval(turn.timer);
  clearTimeout(turn.stoppingTimer);
  const before = [turn.stopping, ...turn.pending];
  turn.stopping = Promise.all(before).then(() => turn.send({ stop: true }));
  return turn.stopping;
}

/** A turn whose every piece of work waits on a person is over for Salt until an answer comes, so nothing stays queued. */
function syncWaiting(turn: RunningTurn): void {
  if (turn.holders === 0 || turn.controller.signal.aborted) return;
  const working = turn.holders > turn.waiting;
  if (working && !turn.pinging) startPinging(turn);
  else if (!working && turn.pinging) void sendStop(turn);
}

/** Throws the `TurnStoppedError` when a member has stopped a turn this code runs in. */
export function throwIfTurnStopped(): void {
  const stopped = inTurn.getStore()?.find((t) => t.controller.signal.aborted);
  if (stopped) throw stopped.controller.signal.reason;
}

/**
 * Awaits `wait` inside the current turn (if any): a member's Stop rejects it with `TurnStoppedError`, after `abandon`.
 * With `onPerson`, the turn also ends while it waits and resumes, same task_id, once it settles.
 */
export async function waitInTurn<T>(wait: Promise<T>, abandon: () => void, opts: { onPerson?: boolean } = {}): Promise<T> {
  const turns = inTurn.getStore() ?? [];
  if (turns.length === 0) return wait;
  let stop!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = () => {
      const turn = turns.find((t) => t.controller.signal.aborted);
      if (!turn) return;
      abandon();
      reject(turn.controller.signal.reason);
    };
  });
  for (const t of turns) t.controller.signal.addEventListener("abort", stop);
  if (opts.onPerson) for (const t of turns) { t.waiting += 1; syncWaiting(t); }
  stop(); // already stopped
  try {
    return await Promise.race([stopped, wait]);
  } finally {
    for (const t of turns) t.controller.signal.removeEventListener("abort", stop);
    if (opts.onPerson) for (const t of turns) { t.waiting -= 1; syncWaiting(t); }
  }
}

// Stop is cooperative: the turn is not over until its work returns, so the pings go on (Salt says "stopping") and
// `stop: true` is sent by `withWorkingTurn` at the real end.
function abortTurn(turn: RunningTurn): void {
  if (turn.controller.signal.aborted) return;
  if (turn.pinging) {
    turn.stoppingTimer = setTimeout(() => {
      turn.pinging = false;
      clearInterval(turn.timer);
    }, STOPPING_PING_MAX_MS);
  }
  turn.controller.abort(new TurnStoppedError());
}

/** A later turn takes the chat: the stopped one must not ping again, or Salt would take it for the current turn. Its
 *  own `stop: true` names its old task_id, so it ends nothing of the new turn. */
function supersede(turn: RunningTurn): void {
  turn.pinging = false;
  clearInterval(turn.timer);
  clearTimeout(turn.stoppingTimer);
}

/** Aborts this agent's running turn in this chat (only if it is `taskId`, when given). True when one was aborted. */
export function stopRunningTurn(agentId: SaltId, chatId: SaltId, taskId?: string): boolean {
  const turn = running.get(keyOf(agentId, chatId));
  if (!turn || turn.controller.signal.aborted || (taskId && turn.taskId !== taskId)) return false;
  abortTurn(turn);
  return true;
}

/**
 * Runs `fn` as one turn: pings while it runs (after a member's Stop too, until `fn` returns), and says `stop: true` once
 * it has ended (returned or threw), so queued messages are delivered. The dispatcher wraps its handlers in this already; use it for work you start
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
  // Work after a Stop is a new turn; only work the stopped handler itself starts stays part of the stopped one.
  if (turn?.controller.signal.aborted && !inTurn.getStore()?.includes(turn)) {
    supersede(turn);
    turn = undefined;
  }
  const started = !turn;
  if (!turn) {
    const taskId = opts.taskId || randomUUID();
    const controller = new AbortController();
    const fresh: RunningTurn = {
      taskId,
      stoppable: false,
      controller,
      holders: 0,
      waiting: 0,
      pinging: false,
      pending: new Set(),
      // A failed ping never reaches the work.
      send: async (extra) => {
        try {
          const result = await client.signalTyping(agent.apiKey, chatId, { working: true, taskId, ...extra });
          if (result && result.stop_requested) abortTurn(fresh);
        } catch {
          // non-fatal by design
        }
      },
    };
    turn = fresh;
    running.set(key, turn);
  }
  const current = turn;
  const outer = inTurn.getStore() ?? [];
  // Work nested in the same turn is not a second piece of work: it must not keep the turn open while it waits.
  const nested = outer.includes(current);
  if (!nested) current.holders += 1;
  if (opts.stoppable) current.stoppable = true;

  const onStop = () => {
    try {
      opts.onStop?.(current.controller.signal.reason as TurnStoppedError);
    } catch {
      // the caller's callback must not break the stop
    }
  };
  if (current.controller.signal.aborted) onStop();
  else current.controller.signal.addEventListener("abort", onStop, { once: true });

  if (started) startPinging(current);
  else syncWaiting(current);
  try {
    return await inTurn.run(nested ? outer : [...outer, current], () => fn({ taskId: current.taskId, signal: current.controller.signal }));
  } finally {
    current.controller.signal.removeEventListener("abort", onStop);
    if (!nested) {
      current.holders -= 1;
      if (current.holders === 0) {
        clearInterval(current.timer);
        clearTimeout(current.stoppingTimer);
        if (running.get(key) === current) running.delete(key);
        // Already said if the turn ended waiting on a person.
        await (current.pinging || current.controller.signal.aborted ? sendStop(current) : current.stopping);
      } else {
        syncWaiting(current);
      }
    }
  }
}

// --- Live events ------------------------------------------------------------------------------------------------------

/** The `agent_turn` live event: someone's turn in `chatId` started, changed, was stopped or ended. A Stop is `updated`
 *  with `stopped: true` (now stopping); `removed` is the end. Refetch `client.getQueue`. */
export interface AgentTurnChangedContext {
  type: "agent_turn";
  action: "created" | "updated" | "removed";
  chatId: SaltId;
  agentId: SaltId;
  stoppable: boolean;
  /** A member stopped it: with `updated` it is still ending, with `removed` it has ended. */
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
