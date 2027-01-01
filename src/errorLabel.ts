// Salt is end-to-end encrypted, so no line this SDK logs may hold decrypted text,
// a reply, a name, or what a card or invoice says. Everything else in an error is
// what a developer debugs with, so the message is logged as it is: Salt's API
// (status, its error and next_step sentences), the network, the disk, argument
// checks, this SDK, and the developer's own handlers.
//
// The message is left out, and the class, status, code and first stack frame are
// logged instead, only when it can hold that content. Two ways to tell:
//   - a parse error: it quotes its input (a frame, a delivery body, the identity
//     store);
//   - the message repeats something from the delivery being handled: a string
//     from the body, text decrypted for it, or the reply being sent.
//
// SALT_LOG_ERROR_MESSAGES=1 logs every message, for debugging on your own machine.
import { AsyncLocalStorage } from "node:async_hooks";

const delivery = new AsyncLocalStorage<Set<string>>();
// An error that left a delivery still quoting it (the socket logs it outside).
const quoting = new WeakSet<object>();

// Ids, types, times and other machine fields of a body are not content, and a
// useful error names them.
const MACHINE_KEY = /(^|_)(id|ids|at|type|event|kind|status|because|signature|key|keys|url|mode|capability|decision|code)$/i;
const WINDOW = 12;

// Records strings, and the content strings inside objects, as private to the
// delivery being handled. Does nothing outside one.
export function notePrivate(value: unknown, key = ""): void {
  const seen = delivery.getStore();
  if (!seen) return;
  if (typeof value === "string") {
    if (value.length >= 4 && !MACHINE_KEY.test(key) && !value.startsWith("-----BEGIN")) seen.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) notePrivate(item, key);
  } else if (value && typeof value === "object") {
    for (const [name, item] of Object.entries(value)) notePrivate(item, name);
  }
}

function quotes(message: string, seen: Set<string>): boolean {
  for (const value of seen) {
    if (value.length <= WINDOW) {
      if (message.includes(value)) return true;
      continue;
    }
    // Any WINDOW characters of it, so a quoted slice counts too.
    for (let i = 0; i + WINDOW <= message.length; i++) {
      if (value.includes(message.slice(i, i + WINDOW))) return true;
    }
  }
  return false;
}

export async function withPrivate<T>(body: unknown, run: () => Promise<T>): Promise<T> {
  const seen = new Set<string>();
  return delivery.run(seen, async () => {
    notePrivate(body);
    try {
      return await run();
    } catch (err) {
      if (err && typeof err === "object" && quotes(String((err as Error).message ?? ""), seen)) quoting.add(err);
      throw err;
    }
  });
}

export function errorLabel(err: unknown): string {
  const e = (err ?? {}) as { name?: string; status?: number; code?: string; message?: unknown; stack?: unknown; body?: unknown };
  const message = typeof e.message === "string" ? e.message : typeof err === "string" ? err : "";
  const show = process.env.SALT_LOG_ERROR_MESSAGES === "1";

  // Salt's own sentences. The query is dropped: a search term can be a name.
  if (message.startsWith("Salt API ")) {
    const next = (e.body as { next_step?: unknown } | undefined)?.next_step;
    const said = show ? message : message.replace(/^(Salt API \S+ [^\s?]+)\?\S*/, "$1");
    return typeof next === "string" && !said.includes(next) ? `${said} Next step: ${next}` : said;
  }

  const seen = delivery.getStore();
  const holdsContent =
    e.name === "SyntaxError" ||
    /is not valid JSON|Unexpected (token|non-whitespace)/.test(message) ||
    (!!err && typeof err === "object" && quoting.has(err)) ||
    (!!seen && quotes(message, seen));
  if (show || !holdsContent) return message || e.name || typeof err;

  const parts = [e.name || typeof err];
  if (e.status) parts.push(`status=${e.status}`);
  if (e.code) parts.push(`code=${e.code}`);
  // Frames are read only from after the message, so a message with a line that
  // looks like a frame cannot get through.
  const stack = typeof e.stack === "string" ? e.stack : "";
  const start = message ? stack.indexOf(message) : 0;
  const frame = start < 0 ? null : stack.slice(start + message.length).match(/\n\s+at ([^\n]+)/);
  if (frame) parts.push(`at=${frame[1]}`);
  parts.push("(message left out: it can hold chat content)");
  return parts.join(" ");
}
