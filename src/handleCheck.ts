// Is a handle free? POST /api/v1/agents/handle_statuses (salt-api 0.300.8): "available" means creating an account
// with it would be accepted. The route is public and counts as one request in the rate limits, up to 100 handles.
import { SaltApiError } from "./apiError.js";
import type { SaltId } from "./ids.js";

/** The most handles the server takes in one request. A longer list is split into several. */
export const HANDLE_BATCH_LIMIT = 100;

export type HandleStatusValue = "available" | "taken" | "reserved" | "invalid" | "duplicate";

export interface HandleStatus {
  /** As you sent it: not trimmed, not lowercased. */
  handle: string;
  /** True when creation would refuse it. A `duplicate` reads false: it is free, but listed more than once. */
  taken: boolean;
  status: HandleStatusValue;
  /** The server's sentence. Absent when `available`. */
  reason?: string;
  /** Only when a public agent holds the handle, with its owner: how you tell your own earlier attempt from someone else's. */
  id?: SaltId;
  owner_id?: SaltId | null;
}

/** A `handles_invalid` or `too_many_handles` refusal. `nextStep` is the server's own instruction. */
export class HandleCheckError extends SaltApiError {
  nextStep?: string;
  received?: number;
  limit?: number;
  constructor(cause: SaltApiError, url: string) {
    super("POST", url, cause.status, cause.body);
    this.name = "HandleCheckError";
    const body = cause.body as { next_step?: string; received?: number; limit?: number };
    this.nextStep = body.next_step;
    this.received = body.received;
    this.limit = body.limit;
    if (this.nextStep) this.message += ` Next step: ${this.nextStep}`;
  }
}

type Answers = { handles: Record<string, Omit<HandleStatus, "handle">> };

const DUPLICATE_REASON = "This handle is in the request more than once.";

// The server's own notion of "the same handle": Ruby strip, then ASCII lowercase.
const sameAs = (h: string): string => h.replace(/^[\0\t\n\v\f\r ]+|[\0\t\n\v\f\r ]+$/g, "").replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * One answer per handle, in the order given, over any transport: `post` sends one body to the route and resolves to
 * its JSON. Lists over 100 are sent as several requests. `client.checkHandles` is this with the SDK's transport.
 */
export async function checkHandlesWith(post: (body: { handles: string[] }) => Promise<unknown>, handles: string[]): Promise<HandleStatus[]> {
  if (!Array.isArray(handles) || !handles.every((h) => typeof h === "string")) throw new TypeError("handles must be a list of strings.");
  const answers = new Map<string, Omit<HandleStatus, "handle">>();
  for (let i = 0; i < handles.length; i += HANDLE_BATCH_LIMIT) {
    const page = (await post({ handles: handles.slice(i, i + HANDLE_BATCH_LIMIT) })) as Answers;
    for (const [handle, answer] of Object.entries(page.handles)) {
      // A handle repeated across two requests keeps a "duplicate" answer from either.
      if (answers.get(handle)?.status !== "duplicate") answers.set(handle, answer);
    }
  }
  const results = handles.map((handle): HandleStatus => {
    const answer = answers.get(handle);
    if (!answer) throw new Error(`Salt did not answer for the handle ${JSON.stringify(handle)}.`);
    return { handle, ...answer };
  });
  // Each request only sees its own repeats, so a split list is checked once more as a whole.
  if (handles.length > HANDLE_BATCH_LIMIT) {
    const seen = new Map<string, number>();
    for (const h of handles) seen.set(sameAs(h), (seen.get(sameAs(h)) ?? 0) + 1);
    for (const r of results) {
      if (r.status === "available" && seen.get(sameAs(r.handle))! > 1) Object.assign(r, { status: "duplicate", reason: DUPLICATE_REASON });
    }
  }
  return results;
}
