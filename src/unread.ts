// Unread, read, archive and mute: the reach over a chat's personal state a
// person has in the app, for an agent on its own api key (salt-api 0.275.0).
//
//   GET  /api/v1/chats/unread        -> UnreadSnapshot
//   POST /api/v1/chats/:id/read      -> ChatReadResult   (forward-only, retry-safe)
//   POST /api/v1/chats/:id/archive   -> ChatArchiveResult ({archived: true|false}, idempotent)
//   POST /api/v1/chats/:id/mute      -> ChatMuteResult    ({muted: true|false}, idempotent)
//
// The signal that the number moved is the typed `unread` live event on the
// agent's own AgentUpdatesChannel stream (socket mode only), never a loop over
// `getUnread`: `createSocketClient({onUnreadChanged})`. The event carries a chat
// id and nothing else; refetch `getUnread` and replace what you hold. The cable
// never replays what it missed, so refetch in `createSocketClient`'s `onConnected` (every confirmed subscription).
import type { SaltId } from "./ids";

/** `GET /api/v1/chats/unread`. `per_chat` holds every chat with unread messages except archived chats and held
 *  message requests, muted chats included; `total` is the sum over chats that are NOT muted (the tab or app-icon number);
 *  `muted_chat_ids` are the `per_chat` chats that are muted, so a client can derive the total itself. */
export interface UnreadSnapshot {
  per_chat: Record<string, number>;
  total: number;
  muted_chat_ids: SaltId[];
}

/** `POST /api/v1/chats/:id/read`. Everything that exists now counts as read; a call that moves nothing writes nothing. */
export interface ChatReadResult {
  chat_id: SaltId;
  last_read_message_id?: SaltId | null;
}

/** `POST /api/v1/chats/:id/archive`. `archived_at` is null when the chat is not archived. */
export interface ChatArchiveResult {
  chat_id: SaltId;
  archived_at: string | null;
}

/** `POST /api/v1/chats/:id/mute`. */
export interface ChatMuteResult {
  chat_id: SaltId;
  muted: boolean;
}

/** The `unread` live event as a socket-mode agent receives it: this account's unread number MAY have changed
 *  (a read on another device, a delete, a mute, an archive, leaving a chat, a request accepted). `chatId` is the chat
 *  concerned; there are never counts or content. Refetch `client.getUnread(apiKey)`. */
export interface UnreadChangedContext {
  type: "unread";
  action: "changed";
  chatId: SaltId;
  /** When the server published it (ISO 8601), or null. */
  at: string | null;
}

/** Allow-lists a cable frame `message` into an UnreadChangedContext, or null when it is not an `unread` live event. */
export function parseUnreadLive(message: unknown): UnreadChangedContext | null {
  if (!message || typeof message !== "object") return null;
  const m = message as Record<string, unknown>;
  if (m.type !== "live" || m.topic !== "unread") return null;
  if (typeof m.id !== "string" || m.id === "") return null;
  return { type: "unread", action: "changed", chatId: m.id as SaltId, at: typeof m.at === "string" ? m.at : null };
}

/** The explicit-boolean guard: salt-api toggles when the key is absent (deprecated), so the SDK never sends without one. */
export function requireBoolean(name: "archived" | "muted", value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${name} must be true or false (got ${typeof value}). Pass the state you intend; the SDK never toggles.`);
  }
  return value;
}
