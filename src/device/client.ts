// The AGENT side of device control: createDeviceClient.
//
// It opens a control session on a device the agent holds a `device.*` mandate
// for, then sends commands (observe / click / type / ...) and awaits the
// device's results. It NEVER contacts the device directly and never learns
// more than the lane carries: every command is the plaintext of a lane message
// the transport encrypts for the lane readers and posts; every result is a
// lane message the dispatcher decrypts and feeds back in here.
//
// This module is transport-agnostic on purpose (DEVICE_PROTOCOL.md / the P1
// contract: "Pure, injected transports, fakes in tests"). The REST calls and
// the encrypt-and-post are injected as `DeviceClientTransport`; httpDevice
// Transport (below) wires them to a real SaltClient, and tests pass a fake.
//
// What it does NOT do: capture a screen or synthesise input. Those live only
// on the device, behind the host's injected handlers. This side just asks.

import {
  CAPABILITY_FOR_OP,
  COMMAND_TTL_MS,
  DeviceProtocolError,
  DEVICE_PROTOCOL_VERSION,
  deviceMessageId,
  decodeDeviceMessage,
  encodeDeviceMessage,
  normalizeAppsChanged,
  normalizePointed,
  normalizeProgress,
  normalizeStill,
  normalizeTaskResult,
  taskCommandBody,
  amendCommandBody,
  TASK_CLIENT_GRACE_MS,
  TASK_TIMEOUT_S_DEFAULT,
  type ClickArgs,
  type DeviceErrorCode,
  type DeviceOp,
  type DevicePauseReason,
  type DeviceResultOp,
  type ErrorResult,
  type FileResult,
  type TaskScreen,
  type KeyArgs,
  type ObservationResult,
  type ObserveArgs,
  type ScrollArgs,
  type SubmitArgs,
  type ElementRef,
  type AppsResult,
  type AppsAccessResult,
  type DeviceSettingsResult,
  type AppsChangedBody,
  type PointedBody,
  type Progress,
  type StillBody,
  type TaskResult,
} from "./protocol.js";
import { sameId, type SaltId } from "../ids.js";

/** Who the lane messages must be encrypted for: every reader's armored public
 *  key. Carried by the `device_session_active` delivery. */
export interface LaneReaders {
  chatId: SaltId;
  publicKeys: string[];
  /** Account ids of the readers, as salt-api names them (`chat.readers = {ids, open:false}`).
   *  Set when the session carried ids and no keys: the transport fetches each key from the
   *  lane chat's members at send time. */
  readerIds?: string[];
  /** Set by the client on an out-of-band send (`cancel`, `amend`): a reader with no key is skipped
   *  rather than stopping the send, as long as one key remains. Content-bearing sends stay strict. */
  lenient?: boolean;
}

/** A send failed because of the lane's readers (one has no key, or the ids are stale). The client
 *  re-reads the session and retries once. */
export class DeviceLaneReaderError extends DeviceProtocolError {
  constructor(message: string) {
    super("failed", message);
  }
}

export type DeviceSessionStatus = "queued" | "requested" | "active" | "paused" | "ended";

export interface DeviceSessionMeta {
  id: SaltId;
  device_id: SaltId;
  agent_id: SaltId;
  mandate_id: SaltId;
  status: DeviceSessionStatus;
  /** `queued` only: 1-based place in the device's queue. */
  position?: number;
  /** `paused` only. */
  pause_reason?: DevicePauseReason;
  /** The lane chat. salt-api sends `readers: {ids: [account ids], open: false}` (or `{open: true}`);
   *  an array of armored public keys is also accepted. */
  chat?: { id: SaltId; readers: string[] | { ids?: string[]; open?: boolean } };
  /** When the device said it RECEIVED the request. `null` = nobody at the computer has it yet
   *  (asleep or offline: the server keeps the request up to 8 hours); absent = an older server. */
  delivered_at?: string | null;
  /** When the server gives up on the request as it stands (ISO time). */
  waits_until?: string | null;
  /** What the agent said it is doing when it opened (its own words, untrusted; null/absent when it gave none). */
  intent?: string | null;
}

/** Thrown by a transport's openSession on `409 {code:"session_live", session_id}`:
 *  this agent already has a live session on the device. open() reattaches. */
export class DeviceSessionLiveError extends Error {
  readonly sessionId: SaltId;
  constructor(sessionId: SaltId) {
    super("session_live");
    this.name = "DeviceSessionLiveError";
    this.sessionId = sessionId;
  }
}

/** A command was refused (or not sent) because the session is paused: the
 *  person is using the machine, or a secure field needs them. Wait for the
 *  `resumed` state (onState) and try again. */
export class DevicePausedError extends DeviceProtocolError {
  readonly reason: DevicePauseReason;
  constructor(reason: DevicePauseReason) {
    super("paused", `device session paused: ${reason}`);
    this.name = "DevicePausedError";
    this.reason = reason;
  }
}

/** What onState emits. */
export type DeviceState =
  | { state: "queued"; position: number }
  | { state: "requested"; delivered?: false }
  | { state: "delivered" }
  | { state: "active" }
  | { state: "paused"; reason: DevicePauseReason }
  | { state: "resumed" }
  | { state: "ended"; reason: string };

/** The injected transport. httpDeviceTransport provides a real one. */
export interface DeviceClientTransport {
  /** POST /api/v1/devices/:id/sessions -> the created session: status
   *  `requested` (device must approve locally), `active`, or `queued` (202,
   *  another agent controls the device). Throws DeviceSessionLiveError on a 409
   *  `session_live`. */
  openSession(deviceId: SaltId, opts?: { intent?: string }): Promise<DeviceSessionMeta>;
  /** POST /api/v1/device_sessions/:sid/reattach -> {session, last_seq}. */
  reattachSession?(sessionId: SaltId): Promise<{ session: DeviceSessionMeta; last_seq: number }>;
  /** GET /api/v1/device_sessions/:sid; used only to learn the lane readers when
   *  a promotion delivery did not carry them. */
  fetchSession?(sessionId: SaltId): Promise<DeviceSessionMeta>;
  /** POST /api/v1/device_sessions/:sid/stop (subtract-only, idempotent). */
  stopSession(sessionId: SaltId): Promise<void>;
  /** DELETE /api/v1/device_sessions/:sid: withdraw a request that is still waiting (`queued` or
   *  `requested`, before the person answered). Best effort; a transport without it falls back to
   *  `stopSession`. */
  withdrawSession?(sessionId: SaltId): Promise<void>;
  /** Encrypt `plaintext` for the current lane readers and POST it as one lane
   *  message. The transport owns the crypto and the readers; this module only
   *  decides the plaintext. */
  postCommand(plaintext: string, readers: LaneReaders): Promise<void>;
}

export interface DeviceClientOptions {
  /** How long a session may sit in `requested` (waiting for the device's local
   *  approval) before open() gives up. Starts only once the device has the request
   *  (`delivered_at` set / `device_session_received`); it does not run while the
   *  request is `queued` or still undelivered (see `queuedTimeoutMs`). Default 8
   *  hours, the longest the server waits for an approval; a server with a shorter
   *  window ends the request first (`request_expired`). */
  approvalTimeoutMs?: number;
  /** How long open() waits while the request is `queued` behind another agent or
   *  undelivered (the computer asleep or offline), before giving up. Default 8 hours,
   *  the server's `UNDELIVERED_TTL`; the server expires it first. */
  queuedTimeoutMs?: number;
  /** Per-command timeout waiting for a result. Default 30s. On timeout the
   *  client sends `cancel {id}`. */
  commandTimeoutMs?: number;
  /** How long a command stays valid (header `exp`). Default COMMAND_TTL_MS. */
  commandTtlMs?: number;
}

export interface DeviceResult {
  op: DeviceResultOp;
  body: unknown;
}

type Pending = {
  resolve: (r: DeviceResult) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** A task or a file send: gets each `progress` line, in the order the device sent them. */
  onProgress?: (p: Progress) => void;
  lastProgressSeq?: number;
  /** Start the timeout again (a file send, on each progress line). */
  heard?: () => void;
};

/** How long `sendFile` waits without hearing from the computer. Each progress line starts it again, so a file of
 *  any size can take as long as it takes; a computer too old to send progress has this long in all. */
const SEND_FILE_TIMEOUT_MS = 10 * 60_000;

/** What `task()` can ask of one request: its own timeout, a progress listener, an abort signal. */
type RequestOptions = {
  /** Called with the command id before the command is sent (a task's id, for `amendTask`). */
  onStart?: (id: string) => void;
  timeoutMs?: number;
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
  /** The timeout is a quiet time: a progress line starts it again. */
  idleTimeout?: boolean;
};

type Listener = (...args: unknown[]) => void;

class CommandTimeout extends Error {}
class CommandAborted extends Error {}

/** After the agent aborts a task it asks the device to stop and waits this long for the device's
 *  own `stopped` result (which carries the steps so far) before giving up on it. */
const TASK_ABORT_GRACE_MS = 10_000;

export interface DeviceClient {
  /** Open a session. By default resolves when it is `active`, waiting through
   *  `queued` (another agent controls the device) and `requested` (the device's
   *  local approval) on `device_session` deliveries, never polling. Rejects if
   *  the device declines, the request expires, or the mandate is gone. With
   *  `{wait: false}` it returns at once with the state the server answered
   *  (e.g. `queued` with `position`); watch onState for the rest. If this
   *  agent already has a live session on the device (409 session_live) it
   *  reattaches and continues at last_seq + 1. */
  open(opts?: { wait?: boolean; intent?: string; signal?: AbortSignal }): Promise<DeviceSessionMeta>;
  observe(args?: ObserveArgs): Promise<ObservationResult>;
  click(args: ClickArgs): Promise<void>;
  type(text: string): Promise<void>;
  key(keys: string[]): Promise<void>;
  scroll(args: ScrollArgs): Promise<void>;
  /** Confirm a named field/form through the accessibility layer (never a keystroke). */
  submit(element: ElementRef): Promise<void>;
  focusApp(app: string): Promise<void>;
  listApps(): Promise<AppsResult>;
  /** Read the apps access list (op `apps_access`, read-only, needs `device.apps`): which apps this computer lets an agent control, which need the person, which are never allowed. */
  appsAccess(): Promise<AppsAccessResult>;
  /** Read the computer's settings and power/display state (op `settings`). Needs a live session only:
   *  no capability, no ask, works with the screen off and with commands off. */
  settings(): Promise<DeviceSettingsResult>;
  /** Change a setting (op `settings` with `{set}`). Any setting the device has can be set; the
   *  result's `changed` lists what applied and `refused` maps each key that did not to
   *  `unknown_setting`, `bad_value` or `declined` (the person said no, or the ask timed out). When the
   *  grant does not act without asking, this raises the person's ask and resolves after the answer. */
  setSettings(set: Record<string, unknown>): Promise<DeviceSettingsResult>;
  readFile(path: string): Promise<FileResult>;
  /** Have the computer upload `path`, of any size, as an encrypted attachment into the session's lane. The
   *  result's `sent` is what sharing it into a chat needs (above DEVICE_SEND_FILE_MAX_BYTES it was sent in
   *  parts and `sent.v` is set); absent means the computer's app is too old to send files. `onProgress` gets
   *  the upload's progress (`step` is the percent). */
  sendFile(path: string, opts?: { onProgress?: (p: Progress) => void }): Promise<FileResult>;
  writeFile(path: string, contentB64: string): Promise<void>;
  /** Hand the computer ONE whole task (op `task`, grant `device.task`) and wait for its checked
   *  result. `goal` is what the person asked for, in plain words (1..2000 characters); `doneWhen`
   *  says how the device should check it worked (<= 500). The device does the work itself: command
   *  output and screenshots never come back, only a `TaskResult` of words and numbers. Rejects with
   *  `bad_args` before sending when the arguments are out of range, `unsupported` when the computer
   *  cannot run tasks, `out_of_scope` without the grant or when the budget is spent. `onProgress`
   *  gets each non-final line in order (at most one every 1 s, newest wins). Waits
   *  `timeoutS + 30` s (default 180 + 30); on that timeout, or when `signal` aborts, it sends
   *  `cancel` with the task's id as `re`. After an abort it waits up to 10 s for the device's
   *  `stopped` result and resolves with it, else rejects. */
  task(
    goal: string,
    opts?: { doneWhen?: string; maxSteps?: number; timeoutS?: number; screen?: TaskScreen; onProgress?: (p: Progress) => void; signal?: AbortSignal; onStart?: (taskId: string) => void }
  ): Promise<TaskResult>;
  /** Change a task that is already running (op `amend`, same grant as `task`): `say` is the new or
   *  changed instruction in plain words (cut to 500 characters). The task takes it up between steps
   *  and carries on with it; this is not a cancel and restart. `taskId` is the id `task()` gave to
   *  its `onStart`; leave it `undefined` when exactly one task is running. Out of band: it takes no
   *  turn behind the running task and the device does not answer, so a task that is unknown or
   *  already over ignores it silently. It changes what the task does and nothing else: it never
   *  approves, grants or lifts a refusal. Rejects with `bad_args` for an empty `say`, and when
   *  there is no live session. Resolves once it is posted. */
  amendTask(taskId: string | undefined, say: string): Promise<void>;
  /** End the session (subtract-only). Safe to call more than once. */
  stop(): Promise<void>;
  /** The live session metadata, or null before open() / after it ended. */
  session(): DeviceSessionMeta | null;
  /** The pause reason while paused, else null. */
  pausedReason(): DevicePauseReason | null;
  /** Feed a `device_session` socket delivery in (promoted / queue_moved /
   *  paused / resumed / ended, and the legacy active / ended types). The
   *  consumer calls this from its dispatcher. */
  handleDelivery(event: string, body: unknown): void;
  /** Feed a decrypted lane message in together with WHO sent it (the sender's account id). Only the
   *  device's own account counts: a person, another agent or anyone else who can post in the lane is
   *  ignored, so no one else can forge a result, a still or a `pointed`. Returns true if it was a
   *  device result this client consumed. */
  handleLaneMessage(plaintext: string, senderId: SaltId): boolean;
  on(event: "active" | "ended" | "ask", cb: Listener): void;
  /** Show Me: a still the computer posted into the lane while a help request is open (op `still`,
   *  unsolicited). The body is allow-listed (`normalizeStill`); a malformed one is dropped. Returns an unsubscribe. */
  onStill(cb: (still: StillBody) => void): () => void;
  /** Show Me: the computer's answer to a person's point (op `pointed`). `pointId` is the SALT-POINT id it
   *  answers (the header's `re`). The body is allow-listed (`normalizePointed`). Returns an unsubscribe. */
  onPointed(cb: (pointed: PointedBody, pointId: string) => void): () => void;
  /** The computer's Apps list changed (op `apps_changed`, unsolicited, only when the session's grant has
   *  `device.apps`): `{at, changed: [bundle ids]}`, ids only. Re-read with `appsAccess()` for the detail.
   *  The body is allow-listed (`normalizeAppsChanged`); a malformed one is dropped. Returns an unsubscribe. */
  onAppsChanged(cb: (change: AppsChangedBody) => void): () => void;
  /** Session state changes: queued(position) / requested / active /
   *  paused(reason) / resumed / ended(reason). Returns an unsubscribe. */
  onState(cb: (s: DeviceState) => void): () => void;
}

export function createDeviceClient(
  transport: DeviceClientTransport,
  params: { deviceId: SaltId },
  options: DeviceClientOptions = {}
): DeviceClient {
  const approvalTimeoutMs = options.approvalTimeoutMs ?? 8 * 60 * 60 * 1000;
  const queuedTimeoutMs = options.queuedTimeoutMs ?? 8 * 60 * 60 * 1000;
  const commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
  const commandTtlMs = options.commandTtlMs ?? COMMAND_TTL_MS;

  let meta: DeviceSessionMeta | null = null;
  let readers: LaneReaders | null = null;
  let seq = 0;
  let pausedReason: DevicePauseReason | null = null;
  const pending = new Map<string, Pending>();
  const listeners: Record<string, Listener[]> = { active: [], ended: [], ask: [] };
  const stateListeners: Array<(s: DeviceState) => void> = [];
  const stillListeners: Array<(s: StillBody) => void> = [];
  const pointedListeners: Array<(p: PointedBody, pointId: string) => void> = [];
  const appsChangedListeners: Array<(c: AppsChangedBody) => void> = [];
  let openResolve: ((m: DeviceSessionMeta) => void) | null = null;
  let openReject: ((e: Error) => void) | null = null;
  let openTimer: ReturnType<typeof setTimeout> | null = null;
  // Single flight: commands run one at a time, in call order.
  let tail: Promise<unknown> = Promise.resolve();
  let inFlight = 0;
  const earlyEnded = new Map<string, string>();
  // The device's clock minus ours, learned from `clock_skew` / `expired` replies.
  let clockOffsetMs = 0;

  function emit(event: string, ...args: unknown[]): void {
    for (const cb of listeners[event] ?? []) {
      try {
        cb(...args);
      } catch {
        /* a listener throwing never breaks the stream */
      }
    }
  }

  function emitState(s: DeviceState): void {
    for (const cb of stateListeners) {
      try {
        cb(s);
      } catch {
        /* a listener throwing never breaks the stream */
      }
    }
  }

  function readersFrom(m: DeviceSessionMeta): LaneReaders | null {
    const raw = m.chat?.readers;
    if (!m.chat || !raw) return null;
    if (Array.isArray(raw)) return raw.length ? { chatId: m.chat.id, publicKeys: raw } : null;
    const ids = Array.isArray(raw.ids) ? raw.ids.map(String) : [];
    return ids.length ? { chatId: m.chat.id, publicKeys: [], readerIds: ids } : null;
  }

  /** Post one lane message. A send that failed on the lane's readers re-reads the session (fresh reader
   *  ids) and tries once more, so one stale or keyless reader cannot block a `cancel` or an `amend`.
   *  `oob` marks those out-of-band sends: a keyless reader is then skipped, not fatal. */
  async function postLane(plaintext: string, r: LaneReaders, oob = false): Promise<void> {
    const send = (rr: LaneReaders): Promise<void> => transport.postCommand(plaintext, oob ? { ...rr, lenient: true } : rr);
    try {
      await send(r);
    } catch (e) {
      if (!(e instanceof DeviceLaneReaderError) || !transport.fetchSession || !meta) throw e;
      const fetched = await transport.fetchSession(meta.id).catch(() => null);
      const fresh = fetched ? readersFrom(fetched) : null;
      if (!fresh || !fetched) throw e;
      readers = fresh;
      meta = { ...meta, chat: fetched.chat ?? meta.chat };
      await send(fresh);
    }
  }

  function failAll(err: Error): void {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  }

  function clearOpenTimer(): void {
    if (openTimer) clearTimeout(openTimer);
    openTimer = null;
  }

  /** The approval clock runs only once the device has the request, never while it is
   *  `queued` or undelivered. */
  function startApprovalTimer(): void {
    startOpenTimer(approvalTimeoutMs, "device did not approve in time");
  }

  /** While queued or undelivered open() waits on its own, much longer clock. */
  function startWaitTimer(): void {
    startOpenTimer(queuedTimeoutMs, "computer did not pick up the request in time");
  }

  function startOpenTimer(ms: number, message: string): void {
    if (!openReject) return;
    clearOpenTimer();
    openTimer = setTimeout(() => {
      openTimer = null;
      const rej = openReject;
      openResolve = openReject = null;
      rej?.(new DeviceProtocolError("failed", message));
    }, ms);
    if (typeof (openTimer as { unref?: () => void }).unref === "function") {
      (openTimer as { unref: () => void }).unref();
    }
  }

  /** A request the device holds: approval clock if delivered (or an older server that never says),
   *  otherwise the long wait. */
  function enterRequested(): void {
    if (meta && meta.delivered_at === null) {
      emitState({ state: "requested", delivered: false });
      startWaitTimer();
    } else {
      emitState({ state: "requested" });
      startApprovalTimer();
    }
  }

  function settleOpen(m: DeviceSessionMeta): void {
    clearOpenTimer();
    const res = openResolve;
    openResolve = openReject = null;
    res?.(m);
  }

  /** The session just became (or was found) active. Readers come from the
   *  payload; if absent they are fetched once. */
  function becomeActive(m: DeviceSessionMeta, announce: boolean): void {
    meta = { ...m, status: "active" };
    pausedReason = null;
    readers = readersFrom(meta);
    const finish = () => {
      settleOpen(meta as DeviceSessionMeta);
      if (announce) {
        emit("active", meta);
        emitState({ state: "active" });
      }
    };
    if (readers || !transport.fetchSession) return finish();
    const sid = meta.id;
    void transport
      .fetchSession(sid)
      .then((f) => {
        if (meta && sameId(meta.id, sid) && f) {
          meta = { ...meta, ...f, status: meta.status };
          readers = readersFrom(meta);
        }
      })
      .catch(() => undefined)
      .then(finish);
  }

  function resetSession(): void {
    meta = null;
    readers = null;
    pausedReason = null;
    seq = 0;
    clockOffsetMs = 0;
  }

  async function open(o: { wait?: boolean; intent?: string; signal?: AbortSignal } = {}): Promise<DeviceSessionMeta> {
    const signal = o.signal;
    if (signal?.aborted) throw new DeviceProtocolError("failed", "open aborted");
    let onAbort: (() => void) | null = null;
    let rejectAborted: (e: Error) => void = () => undefined;
    // The caller is told at once, even while the POST is still in flight (openInner withdraws what it creates).
    const aborted = new Promise<never>((_, reject) => (rejectAborted = reject));
    aborted.catch(() => undefined);
    if (signal) {
      onAbort = () => {
        const sid = meta?.id;
        const waiting = meta !== null && meta.status !== "active" && meta.status !== "paused";
        clearOpenTimer();
        const rej = openReject;
        openResolve = openReject = null;
        rej?.(new DeviceProtocolError("failed", "open aborted"));
        rejectAborted(new DeviceProtocolError("failed", "open aborted"));
        // Do not leave a request holding the computer for hours: withdraw it (best effort).
        if (sid !== undefined && waiting) void (transport.withdrawSession ?? transport.stopSession).call(transport, sid).catch(() => undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const inner = openInner(o);
      inner.catch(() => undefined); // when the abort wins the race, a later failure of the POST is not unhandled
      return signal ? await Promise.race([inner, aborted]) : await inner;
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async function openInner(o: { wait?: boolean; intent?: string; signal?: AbortSignal }): Promise<DeviceSessionMeta> {
    const wait = o.wait !== false;
    if (meta && (meta.status === "active" || meta.status === "paused")) return meta;
    // A previous session's leftovers must never leak into this one.
    resetSession();
    // Register the waiter SYNCHRONOUSLY, before the POST's await yields: the
    // device's `device_session_active` delivery can race ahead of the POST
    // response, and it must find a resolver already in place.
    let waiter: Promise<DeviceSessionMeta> | null = null;
    if (wait) {
      waiter = new Promise<DeviceSessionMeta>((resolve, reject) => {
        openResolve = resolve;
        openReject = reject;
      });
      waiter.catch(() => undefined); // a rejection is delivered to the caller below
    }
    let created: DeviceSessionMeta;
    try {
      created = await transport.openSession(params.deviceId, o.intent !== undefined ? { intent: o.intent } : undefined);
    } catch (e) {
      if (e instanceof DeviceSessionLiveError && !o.signal?.aborted) return reattach(e.sessionId, waiter);
      clearOpenTimer();
      openResolve = openReject = null;
      throw e;
    }
    if (o.signal?.aborted) {
      // Aborted while the POST was in flight: the request now exists on the server (it may sit for 8 hours on a
      // sleeping computer). Withdraw it, or end it if it already went live, and leave nothing behind.
      const live = created.status === "active" || created.status === "paused";
      void (live ? transport.stopSession : (transport.withdrawSession ?? transport.stopSession)).call(transport, created.id).catch(() => undefined);
      clearOpenTimer();
      openResolve = openReject = null;
      meta = null;
      throw new DeviceProtocolError("failed", "open aborted");
    }
    seq = 0;
    const early = earlyEnded.get(String(created.id));
    earlyEnded.clear();
    if (early !== undefined) {
      meta = created;
      handleDelivery("device_session_ended", { session_id: created.id, end_reason: early });
      throw new DeviceProtocolError("failed", `session ended: ${early}`);
    }
    // If a delivery already moved us on while the POST was in flight, its
    // fields (status, chat) win; otherwise take the POST's view.
    meta = meta ? { ...created, ...meta } : created;
    switch (meta.status) {
      case "active":
        becomeActive(meta, true);
        return waiter ? waiter : meta;
      case "queued":
        emitState({ state: "queued", position: meta.position ?? 1 });
        startWaitTimer();
        break;
      case "requested":
        enterRequested();
        break;
      default:
        break;
    }
    if (!waiter) return meta;
    return waiter;
  }

  async function reattach(sessionId: SaltId, waiter: Promise<DeviceSessionMeta> | null): Promise<DeviceSessionMeta> {
    try {
      if (!transport.reattachSession) throw new DeviceProtocolError("failed", "transport cannot reattach");
      const r = await transport.reattachSession(sessionId);
      seq = r.last_seq; // continue at last_seq + 1
      if (r.session.status === "paused") {
        meta = { ...r.session };
        readers = readersFrom(meta);
        pausedReason = meta.pause_reason ?? "paused";
        settleOpen(meta);
        emitState({ state: "paused", reason: pausedReason });
      } else {
        becomeActive(r.session, true);
      }
      return waiter ? await waiter : (meta as DeviceSessionMeta);
    } catch (e) {
      clearOpenTimer();
      openResolve = openReject = null;
      throw e;
    }
  }

  function requireActive(): { m: DeviceSessionMeta; r: LaneReaders } {
    if (pausedReason !== null) throw new DevicePausedError(pausedReason);
    if (!meta || meta.status !== "active") {
      throw new DeviceProtocolError("failed", "no active device session");
    }
    if (!readers) {
      throw new DeviceProtocolError("failed", "session active but lane readers unknown");
    }
    return { m: meta, r: readers };
  }

  /** Post one plaintext and wait for the result keyed to `id`. On the client
   *  timeout, tell the device to drop it (`cancel {id}`) and fail. A task's cancel
   *  also names the task in `re`, and an aborted task gets a short grace to report. */
  async function sendAndWait(
    id: string,
    plaintext: string,
    r: LaneReaders,
    m: DeviceSessionMeta,
    op: string,
    ropts: RequestOptions = {}
  ): Promise<DeviceResult> {
    const isTask = op === "task";
    let aborted = false;
    const result = new Promise<DeviceResult>((resolve, reject) => {
      const arm = () =>
        setTimeout(() => {
          pending.delete(id);
          reject(new CommandTimeout(`${op} timed out`));
        }, ropts.timeoutMs ?? commandTimeoutMs);
      const entry: Pending = { resolve, reject, timer: arm(), onProgress: ropts.onProgress };
      if (ropts.idleTimeout) {
        entry.heard = () => {
          clearTimeout(entry.timer);
          entry.timer = arm();
        };
      }
      pending.set(id, entry);
    });
    result.catch(() => undefined);
    const cancelBody = () =>
      encodeDeviceMessage(
        { v: DEVICE_PROTOCOL_VERSION, id: deviceMessageId(), seq: Math.max(seq, 1), op: "cancel", session: m.id, ...(isTask ? { re: id } : {}) },
        { id }
      );
    const onAbort = (): void => {
      const p = pending.get(id);
      if (!p || aborted) return;
      aborted = true;
      // Ask the device to stop, then give it a moment to say how far it got.
      void postLane(cancelBody(), r, true).catch(() => undefined);
      clearTimeout(p.timer);
      p.timer = setTimeout(() => {
        pending.delete(id);
        p.reject(new CommandAborted("task aborted"));
      }, TASK_ABORT_GRACE_MS);
    };
    if (ropts.signal) {
      if (ropts.signal.aborted) queueMicrotask(onAbort);
      else ropts.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      try {
        await postLane(plaintext, r);
      } catch (e) {
        const p = pending.get(id);
        if (p) {
          clearTimeout(p.timer);
          pending.delete(id);
        }
        throw e;
      }
      try {
        return await result;
      } catch (e) {
        if (e instanceof CommandTimeout) {
          // Out-of-band and best effort: consumes no seq. A command that already
          // started keeps its stored result on the device for a retry by id.
          await postLane(cancelBody(), r, true).catch(() => undefined);
          throw new DeviceProtocolError("failed", e.message);
        }
        if (e instanceof CommandAborted) throw new DeviceProtocolError("failed", e.message);
        throw e;
      }
    } finally {
      ropts.signal?.removeEventListener("abort", onAbort);
    }
  }

  async function execute(op: DeviceOp, args?: unknown, ropts?: RequestOptions): Promise<DeviceResult> {
    if (ropts?.signal?.aborted) throw new DeviceProtocolError("failed", "task aborted");
    const { m, r } = requireActive();
    const id = deviceMessageId(); // reused by every resend of this command
    ropts?.onStart?.(id);
    seq += 1;
    let resynced = false;
    let refreshed = false;
    let skewed = false;
    for (;;) {
      const plaintext = encodeDeviceMessage(
        { v: DEVICE_PROTOCOL_VERSION, id, seq, op, session: m.id, exp: Date.now() + clockOffsetMs + commandTtlMs },
        args
      );
      const res = await sendAndWait(id, plaintext, r, m, op, ropts);
      if (res.op !== "error") return res;
      const b = (res.body ?? {}) as ErrorResult;
      const expected = typeof b.expected_seq === "number" ? b.expected_seq : undefined;
      if (typeof b.now === "number" && Number.isFinite(b.now)) clockOffsetMs = b.now - Date.now();
      if (b.code === "clock_skew" && !skewed) {
        skewed = true;
        if (expected !== undefined) seq = expected;
        continue; // same id and seq, exp corrected to the device's clock
      }
      if (b.code === "out_of_order" && expected !== undefined && !resynced) {
        resynced = true;
        seq = expected; // resend with the SAME id so it cannot run twice
        continue;
      }
      if (b.code === "expired" && !refreshed) {
        refreshed = true;
        if (expected !== undefined) seq = expected;
        continue; // same id and seq, fresh exp
      }
      if (b.code === "paused") {
        if (expected !== undefined) seq = expected - 1;
        // Not a state change (deliveries own that): just fail this call.
        throw new DevicePausedError(b.reason ?? "paused");
      }
      if (expected !== undefined) seq = expected - 1;
      return res;
    }
  }

  function request(op: DeviceOp, args?: unknown, ropts?: RequestOptions): Promise<DeviceResult> {
    if (pausedReason !== null) return Promise.reject(new DevicePausedError(pausedReason));
    const run = inFlight === 0 ? execute(op, args, ropts) : tail.then(() => execute(op, args, ropts));
    inFlight += 1;
    tail = run.then(
      () => undefined,
      () => undefined
    ).then(() => {
      inFlight -= 1;
    });
    return run;
  }

  // Typed wrappers. Each throws a DeviceProtocolError on an `error` result and
  // on an `ask` result (the person has to act at the machine first).
  function expect(op: DeviceOp, wantOp: DeviceResultOp): (args?: unknown, ropts?: RequestOptions) => Promise<unknown> {
    return async (args?: unknown, ropts?: RequestOptions) => {
      const res = await request(op, args, ropts);
      if (res.op === "error") {
        const b = (res.body ?? {}) as { code?: DeviceErrorCode; message?: string };
        throw new DeviceProtocolError(b.code ?? "failed", b.message);
      }
      if (res.op === "ask") {
        const reason = ((res.body ?? {}) as { reason?: string }).reason ?? "the device is waiting for the person";
        emit("ask", reason);
        throw new DeviceProtocolError("needs_approval", reason);
      }
      if (res.op !== wantOp) {
        throw new DeviceProtocolError("failed", `expected ${wantOp}, got ${res.op}`);
      }
      return res.body;
    };
  }

  const doObserve = expect("observe", "observation");
  const doClick = expect("click", "ack");
  const doType = expect("type", "ack");
  const doKey = expect("key", "ack");
  const doScroll = expect("scroll", "ack");
  const doSubmit = expect("submit", "ack");
  const doFocus = expect("focus_app", "ack");
  const doListApps = expect("list_apps", "apps");
  const doAppsAccess = expect("apps_access", "apps_access");
  const doSettings = expect("settings", "settings");
  const doReadFile = expect("read_file", "file");
  const doWriteFile = expect("write_file", "ack");
  const doTask = expect("task", "task_result");

  function handleDelivery(kind: string, body: unknown): void {
    if (!kind.startsWith("device_session")) return;
    const b = (body ?? {}) as Record<string, unknown>;
    const type = typeof b.type === "string" ? b.type : kind;
    // New deliveries carry `event`; the legacy ones only a `device_session_<x>` type.
    const ev = typeof b.event === "string" ? b.event : type.replace(/^device_session_?/, "");
    // The API's delivery IS the session JSON plus type/event/session_id; older
    // shapes nest it under `session`.
    const flat = typeof b.id === "string" && typeof b.status === "string";
    const sess =
      b.session && typeof b.session === "object"
        ? (b.session as DeviceSessionMeta)
        : flat
          ? ({ ...b } as unknown as DeviceSessionMeta)
          : undefined;
    if (flat && sess) {
      delete (sess as unknown as Record<string, unknown>).type;
      delete (sess as unknown as Record<string, unknown>).event;
      delete (sess as unknown as Record<string, unknown>).session_id;
    }
    const sid = (sess?.id ?? b.session_id) as SaltId | undefined;
    // A delivery about another computer is not ours (an agent can hold sessions on several).
    const dev = (sess?.device_id ?? b.device_id) as SaltId | undefined;
    if (dev !== undefined && !sameId(dev, params.deviceId)) return;
    if (meta && sid !== undefined && !sameId(sid, meta.id)) return;
    const status = (b.status ?? sess?.status) as DeviceSessionStatus | undefined;

    switch (ev) {
      case "active":
      case "promoted": {
        if (!meta && !sess) return;
        const merged = { ...(meta ?? ({} as DeviceSessionMeta)), ...(sess ?? {}) } as DeviceSessionMeta;
        if (sid !== undefined) merged.id = sid;
        if (ev === "active" || status === "active") {
          becomeActive(merged, true);
        } else {
          meta = { ...merged, status: "requested" };
          enterRequested();
        }
        break;
      }
      case "received": {
        // The device has the request: the approval clock starts now, the long wait ends.
        if (!meta || meta.status === "active" || meta.status === "paused") return;
        meta = { ...meta, ...(sess ?? {}), status: "requested", delivered_at: (b.delivered_at as string | undefined) ?? new Date().toISOString() };
        emitState({ state: "delivered" });
        startApprovalTimer();
        break;
      }
      case "queue_moved": {
        if (!meta) return;
        const position = Number(b.position);
        if (!Number.isFinite(position)) return;
        meta = { ...meta, status: "queued", position };
        emitState({ state: "queued", position });
        if (!openTimer) startWaitTimer();
        break;
      }
      case "paused": {
        if (!meta) return;
        const reason = (b.pause_reason ?? b.reason ?? "paused") as DevicePauseReason;
        pausedReason = reason;
        meta = { ...meta, status: "paused", pause_reason: reason };
        emitState({ state: "paused", reason });
        break;
      }
      case "resumed": {
        if (!meta) return;
        pausedReason = null;
        meta = { ...meta, status: "active", pause_reason: undefined };
        emitState({ state: "resumed" });
        break;
      }
      case "ended": {
        // Before the session is known, an `ended` may be about an OLDER session of
        // this agent: hold it, apply it only if it turns out to be ours.
        if (!meta) {
          if (sid !== undefined) earlyEnded.set(String(sid), (b.end_reason as string) ?? "ended");
          return;
        }
        const reason = (b.end_reason as string) ?? "ended";
        if (meta) meta.status = "ended";
        pausedReason = null;
        readers = null;
        clearOpenTimer();
        const err = new DeviceProtocolError("failed", `session ended: ${reason}`);
        const rej = openReject;
        openResolve = openReject = null;
        rej?.(err);
        failAll(err);
        emit("ended", reason);
        emitState({ state: "ended", reason });
        break;
      }
      default:
        break;
    }
  }

  function safely(fn: () => void): void {
    try {
      fn();
    } catch {
      /* a listener throwing never breaks the stream */
    }
  }

  function handleLaneMessage(plaintext: string, senderId?: SaltId): boolean {
    if (senderId == null || !sameId(senderId, params.deviceId)) return false;
    let decoded;
    try {
      decoded = decodeDeviceMessage(plaintext);
    } catch {
      return false; // a malformed device line from the device: not ours to answer
    }
    if (!decoded) return false;
    const { header, body } = decoded;
    if (!meta || !sameId(header.session, meta.id)) return false;
    // Show Me: the two device-to-agent ops that are not answers to a command.
    if (header.op === "still" && header.re === undefined) {
      const still = normalizeStill(body);
      if (still) for (const cb of [...stillListeners]) safely(() => cb(still));
      return true;
    }
    if (header.op === "pointed" && header.re !== undefined) {
      const pointed = normalizePointed(body);
      if (pointed) for (const cb of [...pointedListeners]) safely(() => cb(pointed, header.re as string));
      return true;
    }
    if (header.op === "apps_changed" && header.re === undefined) {
      const change = normalizeAppsChanged(body);
      if (change) for (const cb of [...appsChangedListeners]) safely(() => cb(change));
      return true;
    }
    if (header.re === undefined) return false; // a result always answers a command id
    const p = pending.get(header.re);
    if (!p) return false;
    if (header.op === "progress") {
      p.heard?.();
      // Non-final: the command stays pending. Delivered in the order the device sent them; a
      // line that arrives after a newer one is dropped, and only the allow-listed fields get through.
      const line = normalizeProgress(body);
      if (p.onProgress && line && (p.lastProgressSeq === undefined || header.seq > p.lastProgressSeq)) {
        p.lastProgressSeq = header.seq;
        try {
          p.onProgress(line);
        } catch {
          /* a callback throwing never breaks the stream */
        }
      }
      return true;
    }
    clearTimeout(p.timer);
    pending.delete(header.re);
    p.resolve({ op: header.op as DeviceResultOp, body });
    return true;
  }

  return {
    open,
    observe: (args?: ObserveArgs) => doObserve(args ?? { target: "screen" }) as Promise<ObservationResult>,
    click: (args: ClickArgs) => doClick(args).then(() => undefined),
    type: (text: string) => doType({ text }).then(() => undefined),
    key: (keys: string[]) => doKey({ keys } satisfies KeyArgs).then(() => undefined),
    scroll: (args: ScrollArgs) => doScroll(args).then(() => undefined),
    submit: (element: ElementRef) => doSubmit({ element } satisfies SubmitArgs).then(() => undefined),
    focusApp: (app: string) => doFocus({ app }).then(() => undefined),
    listApps: () => doListApps() as Promise<AppsResult>,
    appsAccess: () => doAppsAccess() as Promise<AppsAccessResult>,
    settings: () => doSettings({}) as Promise<DeviceSettingsResult>,
    setSettings: (set: Record<string, unknown>) => doSettings({ set }) as Promise<DeviceSettingsResult>,
    readFile: (path: string) => doReadFile({ path }) as Promise<FileResult>,
    sendFile: (path: string, opts: { onProgress?: (p: Progress) => void } = {}) =>
      doReadFile({ path, send: true }, { timeoutMs: SEND_FILE_TIMEOUT_MS, idleTimeout: true, onProgress: opts.onProgress }) as Promise<FileResult>,
    writeFile: (path: string, contentB64: string) => doWriteFile({ path, content_b64: contentB64 }).then(() => undefined),
    async task(goal, opts = {}) {
      // Refuses here what the device would refuse, before anything is sent.
      const args = taskCommandBody(goal, { doneWhen: opts.doneWhen, maxSteps: opts.maxSteps, timeoutS: opts.timeoutS, screen: opts.screen });
      const timeoutS = args.timeout_s ?? TASK_TIMEOUT_S_DEFAULT;
      const body = await doTask(args, {
        timeoutMs: timeoutS * 1000 + TASK_CLIENT_GRACE_MS,
        onProgress: opts.onProgress,
        signal: opts.signal,
        onStart: opts.onStart,
      });
      return normalizeTaskResult(body);
    },
    async amendTask(taskId, say) {
      const args = amendCommandBody(say, taskId);
      // A paused session still takes it (the host reads it before the pause gate, as it reads cancel).
      const m = meta;
      if (!m || (m.status !== "active" && m.status !== "paused")) throw new DeviceProtocolError("failed", "no active device session");
      const r = readers;
      if (!r) throw new DeviceProtocolError("failed", "session active but lane readers unknown");
      // Out of band like cancel: no seq is used, and nothing waits for an answer.
      // `exp` as on every command: the device refuses a stale amend and applies a replayed one once.
      await postLane(
        encodeDeviceMessage(
          { v: DEVICE_PROTOCOL_VERSION, id: deviceMessageId(), seq: Math.max(seq, 1), op: "amend", session: m.id, exp: Date.now() + clockOffsetMs + commandTtlMs, ...(taskId !== undefined ? { re: taskId } : {}) },
          args
        ),
        r,
        true
      );
    },
    async stop() {
      const id = meta?.id;
      if (!id) return;
      try {
        await transport.stopSession(id);
      } finally {
        if (meta) meta.status = "ended";
        readers = null;
        failAll(new DeviceProtocolError("failed", "session stopped"));
      }
    },
    session: () => meta,
    pausedReason: () => pausedReason,
    handleDelivery,
    handleLaneMessage,
    on: (event, cb) => {
      (listeners[event] ??= []).push(cb);
    },
    onStill: (cb) => {
      stillListeners.push(cb);
      return () => {
        const i = stillListeners.indexOf(cb);
        if (i >= 0) stillListeners.splice(i, 1);
      };
    },
    onAppsChanged: (cb) => {
      appsChangedListeners.push(cb);
      return () => {
        const i = appsChangedListeners.indexOf(cb);
        if (i >= 0) appsChangedListeners.splice(i, 1);
      };
    },
    onPointed: (cb) => {
      pointedListeners.push(cb);
      return () => {
        const i = pointedListeners.indexOf(cb);
        if (i >= 0) pointedListeners.splice(i, 1);
      };
    },
    onState: (cb) => {
      stateListeners.push(cb);
      return () => {
        const i = stateListeners.indexOf(cb);
        if (i >= 0) stateListeners.splice(i, 1);
      };
    },
    _capabilityForOp: CAPABILITY_FOR_OP, // re-exported for consumers that gate before sending
  } as DeviceClient & { _capabilityForOp: typeof CAPABILITY_FOR_OP };
}
