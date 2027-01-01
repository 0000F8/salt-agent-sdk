// Salt is end-to-end encrypted, so nothing this SDK logs may hold message text.
// An error's message can: a JSON parse error quotes its input (a frame, a
// delivery body, the identity store with its keys), and a handler's own error
// can quote whatever it was working on. So the log gets the class, status, code,
// type, the Salt API method and path, and the first stack frame.
//
// SALT_LOG_ERROR_MESSAGES=1 adds the message back, for a developer debugging
// their own agent on their own machine. It is off by default.
export function errorLabel(err: unknown): string {
  const e = (err ?? {}) as {
    name?: string;
    status?: number;
    code?: string;
    message?: unknown;
    stack?: unknown;
    error?: { type?: string; error?: { type?: string } };
  };
  const message = typeof e.message === "string" ? e.message : "";
  const parts = [e.name || typeof err];
  const type = e.error?.error?.type ?? e.error?.type;
  if (e.status) parts.push(`status=${e.status}`);
  if (e.code) parts.push(`code=${e.code}`);
  if (type) parts.push(`type=${type}`);
  const call = message.match(/^Salt API ([A-Z]+) ([^\s?]+)/);
  if (call) parts.push(`call=${call[1]} ${call[2]}`);
  // Frames are read only from after the message, so a message with a line that
  // looks like a frame cannot get through.
  const stack = typeof e.stack === "string" ? e.stack : "";
  const start = message ? stack.indexOf(message) : 0;
  const frame = start < 0 ? null : stack.slice(start + message.length).match(/\n\s+at ([^\n]+)/);
  if (frame) parts.push(`at=${frame[1]}`);
  if (process.env.SALT_LOG_ERROR_MESSAGES === "1" && message) parts.push(`message=${message}`);
  return parts.join(" ");
}
