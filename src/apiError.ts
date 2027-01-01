// SaltApiError lives in its own module so the typed refusals (mailgrant.ts, folderArchives.ts) can extend it without
// importing client.ts, which imports them. client.ts re-exports it, so `import { SaltApiError } from "./client"` is unchanged.
import type { GrantAsk, GrantNeeded } from "./client.js";

export class SaltApiError extends Error {
  status: number;
  body: unknown;
  /** Salt's machine-readable refusal code (`{error, code}`), when the body carries one. */
  code?: string;
  /** Seconds to wait, from `Retry-After`, on a 429 (e.g. `too_many_attempts` from the password-gated reset). */
  retryAfterSeconds?: number;
  /** The grant that would unlock a refused call, when the refusal names one (missing authority for an agent caller). */
  grant?: GrantNeeded;
  /** A ready request that files the ask for `grant`. Pass `err.ask.body` to `client.requestGrant`, adding `reason`. Absent when the call is the owner's to decide alone (e.g. a spending freeze). */
  ask?: GrantAsk;

  constructor(method: string, url: string, status: number, body: unknown) {
    // Salt's refusals carry one plain sentence ({error: "..."}). Put it in
    // the message: a tool result that says only "-> 422" leaves a model
    // guessing, while "The person has not said anything since the last
    // hand-off. Answer them yourself..." tells it what to do instead.
    // POST /auth (self-registration) answers {status: {message}} instead.
    const b = body && typeof body === "object" ? (body as { error?: unknown; status?: { message?: unknown } }) : undefined;
    const sentence = typeof b?.error === "string" ? b.error : typeof b?.status?.message === "string" ? b.status.message : undefined;
    const reason = sentence ? `: ${sentence}` : "";
    super(`Salt API ${method} ${url} -> ${status}${reason}`);
    this.name = "SaltApiError";
    this.status = status;
    this.body = body;
    if (typeof (b as { code?: unknown } | undefined)?.code === "string") this.code = (b as { code: string }).code;
    const env = body && typeof body === "object" ? (body as { grant?: unknown; ask?: unknown }) : undefined;
    if (env?.grant && typeof env.grant === "object" && typeof (env.grant as { capability?: unknown }).capability === "string") this.grant = env.grant as GrantNeeded;
    if (env?.ask && typeof env.ask === "object" && typeof (env.ask as { path?: unknown }).path === "string") this.ask = env.ask as GrantAsk;
  }
}

/** What a Salt answer says to do about it, for whoever reads the result (a model included): `code`, `next_step`, the chat ids
 *  of `already_a_lane`, and `file_added: false` (a folder message that filed nothing). Only what the answer holds. */
export function answerNotes(answer: unknown): { code?: string; next_step?: string; chat_id?: string | number; host_chat_id?: string | number; file_added?: false } {
  const a = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
  const out: ReturnType<typeof answerNotes> = {};
  if (typeof a.code === "string") out.code = a.code;
  if (typeof a.next_step === "string") out.next_step = a.next_step;
  // Chat ids mean something only beside a code or a next step; an ordinary message row has its own `chat_id`.
  if (out.code || out.next_step) {
    for (const key of ["chat_id", "host_chat_id"] as const) {
      if (typeof a[key] === "string" || typeof a[key] === "number") out[key] = a[key] as string | number;
    }
  }
  if (a.file_added === false) out.file_added = false;
  return out;
}

/** A refusal's message with the body's notes on it, for the callers that only ever see `err.message`. Adds nothing twice. */
export function withAnswerNotes(message: string, body: unknown): string {
  const said = Object.entries(answerNotes(body))
    .filter(([key, value]) => !message.includes(key === "next_step" ? String(value) : `${key}: ${value}`))
    .map(([key, value]) => (key === "next_step" ? `Next step: ${value}` : `${key}: ${value}`));
  return said.length ? `${message} [${said.join("; ")}]` : message;
}
