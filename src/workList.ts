// Your work: what agents are doing for an account, in one list (salt-api `WorkFeed`).
//
//   GET /api/v1/work?state=open|closed|all&chat_id=&agent_id=&cursor=  -> WorkPage
//   GET /api/v1/work/{plan|team_goal|job}/{ref}                        -> WorkItemPage
//   PUT /api/v1/work/job/{ref}                                         -> {item}   (an agent's own api key, or OAuth `chat`)
//   POST /api/v1/work/job/{ref}/stop?agent_id=                         -> {item, stop}
//
// Plans and team goals are listed by Salt itself. A JOB is a row the agent reports, because Salt cannot read the agent's own
// lanes: ids and states only, never a title or any content. Send it when the job starts, waits and ends. This is not
// `report_progress`: that posts an encrypted work report into a lane; this puts a state on the Work list.
//
// The signal that an item changed is the live topic `work`. Nothing here needs a loop: read when asked.
import type { SaltId } from "./ids";
import { SaltApiError } from "./apiError";

export const WORK_ITEM_KINDS = ["plan", "team_goal", "job"] as const;
export type WorkItemKind = (typeof WORK_ITEM_KINDS)[number];

export const WORK_ITEM_STATES = ["needs_you", "running", "held_up", "paused", "scheduled", "done", "stopped"] as const;
export type WorkItemState = (typeof WORK_ITEM_STATES)[number];

export const WORK_LIST_FILTERS = ["open", "closed", "all"] as const;
export type WorkListFilter = (typeof WORK_LIST_FILTERS)[number];

/** A job's own id: letters, digits, dot, colon, dash or underscore, at most 80. */
export const WORK_JOB_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

export interface WorkItemLink {
  kind: WorkItemKind;
  ref: string;
}

export interface WorkSteps {
  step: number;
  of: number;
}

/** One piece of work, as the caller reads it. `state` is per viewer: only whoever has to act reads `needs_you` (with `needs`),
 *  everyone else who can see it reads `held_up`. A job's `title` is always null: Salt cannot read it. */
export interface WorkItem {
  kind: WorkItemKind;
  ref: string;
  parent: WorkItemLink | null;
  chat_id: SaltId | null;
  agent: { id: SaltId; username: string; display_name: string | null } | null;
  owner_id: SaltId | null;
  title: string | null;
  state: WorkItemState;
  needs: { kind: "approval" | "payment" | "question" | "other"; task_id: string | null } | null;
  progress: WorkSteps | null;
  started_at: string | null;
  updated_at: string | null;
  closed_at: string | null;
  /** Jobs only: when someone first asked the agent to stop it (ISO 8601), else null. If it is set on the answer to your
   *  report, stop the work and report the job as `stopped`. Cleared when a closed job is reported open again. */
  stop_requested_at: string | null;
  /** Who asked. Only the reporting agent gets it; null for everyone else. */
  stop_requested_by: SaltId | null;
  /** The work page on the web, e.g. `/work/job/<ref>`. */
  url: string;
  chat_url: string | null;
}

export interface WorkPage {
  items: WorkItem[];
  next_cursor: string | null;
  counts: { needs_you: number; running: number; scheduled: number; done: number };
}

export interface WorkItemPage {
  item: WorkItem;
  children: WorkItem[];
  parent: WorkItem | null;
}

export interface GetWorkItemOptions {
  /** For a job: a ref is unique per agent, so this picks one when two agents you can see use it (`item.agent.id`). Without
   *  it the one updated last answers. */
  agentId?: SaltId;
}

export type StopWorkOptions = GetWorkItemOptions;

/** `requested` (202): the agent was asked; the job changes when it reports `stopped`, so show "Stopping" until then.
 *  `already_over` (200): it is done or stopped already. Safe to repeat: each call asks again. */
export interface StopWorkResult {
  item: WorkItem;
  stop: "requested" | "already_over";
}

/** A refused stop: `not_stoppable` (409, an unfinished `paid-` call), `not_found` (404: unknown, not yours to stop, or your
 *  own job, which you end with `reportWork` instead) or `invalid_agent_id` (422). `nextStep` is Salt's sentence. */
export class WorkStopError extends SaltApiError {
  ref: string;
  nextStep: string;

  constructor(method: string, url: string, status: number, body: unknown, ref: string) {
    super(method, url, status, body);
    this.name = "WorkStopError";
    this.ref = ref;
    const next = (body as { next_step?: unknown } | undefined)?.next_step;
    this.nextStep = typeof next === "string" ? next : "";
    if (this.nextStep) this.message = `${this.message} ${this.nextStep}`;
  }
}

export const WORK_STOP_CODES = ["not_stoppable", "not_found", "invalid_agent_id"];

/** 403 `guest_restricted`: a guest account has no Work list, on any of the four calls. */
export class WorkGuestError extends SaltApiError {
  nextStep: string;

  constructor(method: string, url: string, status: number, body: unknown) {
    super(method, url, status, body);
    this.name = "WorkGuestError";
    this.nextStep = GUEST_NEXT_STEP;
    this.message = `${this.message} ${this.nextStep}`;
  }
}

export const GUEST_NEXT_STEP = "This is a guest account: create a full account (or use a full account's key), then call again.";

/** The path of `POST /api/v1/work/job/:ref/stop`. */
export function workStopPath(ref: string, opts: StopWorkOptions = {}): string {
  if (!WORK_JOB_REF.test(ref)) throw new TypeError("A job's ref is letters, digits, dot, colon, dash or underscore, at most 80.");
  const query = opts.agentId ? `?${new URLSearchParams({ agent_id: String(opts.agentId) })}` : "";
  return `/api/v1/work/job/${encodeURIComponent(ref)}/stop${query}`;
}

export interface ListWorkOptions {
  /** Default `open`: anything not done or stopped. */
  state?: WorkListFilter;
  chatId?: SaltId;
  agentId?: SaltId;
  cursor?: string;
}

/** What `client.reportWork` sends. It REPLACES the job's row: leaving out `parent` or `progress` clears them
 *  (`startedAt` is kept). */
export interface ReportWorkParams {
  /** A chat you are a member of: the job is for the other person (1:1 or private lane), or in a group the room's owner and your owner. */
  chatId: SaltId;
  state: WorkItemState;
  /** Work you take part in that this job is a piece of. */
  parent?: WorkItemLink | null;
  progress?: WorkSteps | null;
  /** ISO 8601. */
  startedAt?: string | Date | null;
}

/** The query for `GET /api/v1/work`, without the `?`. */
export function workListQuery(opts: ListWorkOptions = {}): string {
  const params = new URLSearchParams();
  if (opts.state !== undefined) {
    if (!WORK_LIST_FILTERS.includes(opts.state)) throw new TypeError(`state is one of ${WORK_LIST_FILTERS.join(", ")}.`);
    params.set("state", opts.state);
  }
  if (opts.chatId) params.set("chat_id", String(opts.chatId));
  if (opts.agentId) params.set("agent_id", String(opts.agentId));
  if (opts.cursor) params.set("cursor", opts.cursor);
  return params.toString();
}

/** The path of one item, after checking the kind and the ref. */
export function workItemPath(kind: WorkItemKind, ref: string, opts: GetWorkItemOptions = {}): string {
  if (!WORK_ITEM_KINDS.includes(kind)) throw new TypeError(`kind is one of ${WORK_ITEM_KINDS.join(", ")}.`);
  if (!ref) throw new TypeError("ref is required.");
  const query = opts.agentId ? `?${new URLSearchParams({ agent_id: String(opts.agentId) })}` : "";
  return `/api/v1/work/${kind}/${encodeURIComponent(ref)}${query}`;
}

/** The body of `PUT /api/v1/work/job/:ref`, with the mistakes the server would refuse caught first. */
export function workReportBody(ref: string, params: ReportWorkParams): Record<string, unknown> {
  if (!WORK_JOB_REF.test(ref)) throw new TypeError("A job's ref is letters, digits, dot, colon, dash or underscore, at most 80.");
  if (!params.chatId) throw new TypeError("chatId is required: a chat you are a member of.");
  if (!WORK_ITEM_STATES.includes(params.state)) throw new TypeError(`state is one of ${WORK_ITEM_STATES.join(", ")}.`);
  const body: Record<string, unknown> = { chat_id: params.chatId, state: params.state };
  if (params.parent) body.parent = { kind: params.parent.kind, ref: params.parent.ref };
  if (params.progress) {
    const { step, of } = params.progress;
    if (!Number.isInteger(step) || !Number.isInteger(of) || step < 0 || of < 1 || step > of) {
      throw new TypeError("progress is {step, of}: whole numbers, of at least 1, step no more than of.");
    }
    body.progress = { step, of };
  }
  if (params.startedAt) body.started_at = params.startedAt instanceof Date ? params.startedAt.toISOString() : params.startedAt;
  return body;
}
