// The notification settings grid for an agent on its own api key (salt-api 0.275.0):
//
//   GET   /api/v1/activity/settings   -> NotificationSettings
//   PATCH /api/v1/activity/settings   {categories: {chats: {push: false}}}  -> NotificationSettings (only named cells change)
//   POST  /api/v1/account             {notify_messages?, notify_emails?}    -> the session record (masters)
//
// Cells are category x channel booleans. A channel is on only when its cell AND the matching master allow it
// (`notify_messages` for push, `notify_emails` for email); critical kinds stay in the bell whatever `in_app` says
// (`critical_always_in_bell`). Every value must be a real boolean: the SDK refuses anything else before a request.

/** The categories salt-api accepts (Activity::CATEGORIES). `GET /api/v1/activity/kinds` is the live catalogue. */
export const NOTIFICATION_CATEGORIES = ["chats", "posts", "money", "jobs", "access", "agents", "devices", "plugins", "account"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/** The channels a cell can switch (ActivityPreference::CHANNELS). */
export const NOTIFICATION_CHANNELS = ["in_app", "push", "email"] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export type NotificationCells = Record<NotificationChannel, boolean>;

/** The two push-by-kind switches, only under `categories.chats` (salt-api 0.278.0). On (default): nothing changes. Off: being
 *  addressed gives this member no push an ordinary message in that chat would not have given (a mention no longer breaks
 *  through a mute; a reply does not push an observer). Chats push off or the push master off silences everything either way. */
export const CHATS_PUSH_KINDS = ["push_mentions", "push_replies"] as const;
export type ChatsPushKind = (typeof CHATS_PUSH_KINDS)[number];

/** Which channels of a category govern anything: a channel is `governs` when at least one kind in the category can use it. A cell
 *  whose channel is not governed still stores a value (no 422) but changes nothing; show it as a dash. */
export type NotificationGoverns = Record<NotificationChannel, boolean>;

/** The chats row: the three cells plus the two push-by-kind switches. */
export type ChatsNotificationCells = NotificationCells & Record<ChatsPushKind, boolean>;

/** `GET`/`PATCH /api/v1/activity/settings`. */
export interface NotificationSettings {
  categories: { [C in NotificationCategory]: (C extends "chats" ? ChatsNotificationCells : NotificationCells) & { governs: NotificationGoverns } };
  /** Master for push (chat messages and the rest that rings a device). */
  notify_messages: boolean;
  /** Master for email (the unread digest and other mail). */
  notify_emails: boolean;
  /** Whether the web app plays its in-app message sound (salt-api 0.278.0). The server plays nothing; an agent receives no
   *  sound, so for an agent account it is stored and returned but changes nothing the agent itself receives. */
  notification_sound: boolean;
  critical_always_in_bell: boolean;
}

/** The cells to change: any categories, any channels, true or false. Only the named cells change. */
export type NotificationCellChanges = {
  [C in NotificationCategory]?: { [H in NotificationChannel]?: boolean } & (C extends "chats" ? { [K in ChatsPushKind]?: boolean } : {});
};

/** The masters and the sound switch, from `POST /api/v1/account`. */
export interface NotificationMasters {
  notify_messages: boolean;
  notify_emails: boolean;
  notification_sound: boolean;
}

/** Validates `changes` exactly as salt-api would (known category, known channel, real boolean, at least one cell) and
 *  returns it as the request body. Throws a TypeError naming the problem, before any request. */
export function checkCellChanges(changes: unknown): NotificationCellChanges {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
    throw new TypeError("categories must be an object like { chats: { push: false } }.");
  }
  let cells = 0;
  for (const [category, channels] of Object.entries(changes as Record<string, unknown>)) {
    if (!(NOTIFICATION_CATEGORIES as readonly string[]).includes(category)) {
      throw new TypeError(`Unknown category "${category}". Use one of: ${NOTIFICATION_CATEGORIES.join(", ")}.`);
    }
    if (!channels || typeof channels !== "object" || Array.isArray(channels)) {
      throw new TypeError(`${category} needs an object of channels (${NOTIFICATION_CHANNELS.join(", ")}).`);
    }
    for (const [channel, value] of Object.entries(channels as Record<string, unknown>)) {
      if ((CHATS_PUSH_KINDS as readonly string[]).includes(channel)) {
        if (category !== "chats") throw new TypeError(`${channel} exists only under chats (salt-api answers 422 for ${category}.${channel}).`);
      } else if (!(NOTIFICATION_CHANNELS as readonly string[]).includes(channel)) {
        throw new TypeError(`Unknown channel "${channel}". Use one of: ${[...NOTIFICATION_CHANNELS, ...(category === "chats" ? CHATS_PUSH_KINDS : [])].join(", ")}.`);
      }
      if (typeof value !== "boolean") throw new TypeError(`${category}.${channel} must be true or false.`);
      cells += 1;
    }
  }
  if (cells === 0) throw new TypeError("Name at least one cell to change, e.g. { chats: { push: false } }.");
  return changes as NotificationCellChanges;
}

/** Validates the masters body: at least one of the three, each a real boolean. */
export function checkMasters(
  input: { notifyMessages?: unknown; notifyEmails?: unknown; notificationSound?: unknown } | undefined,
): { notify_messages?: boolean; notify_emails?: boolean; notification_sound?: boolean } {
  const body: { notify_messages?: boolean; notify_emails?: boolean; notification_sound?: boolean } = {};
  for (const [key, field, value] of [
    ["notifyMessages", "notify_messages", input?.notifyMessages],
    ["notifyEmails", "notify_emails", input?.notifyEmails],
    ["notificationSound", "notification_sound", input?.notificationSound],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new TypeError(`${key} must be true or false.`);
    body[field] = value;
  }
  if (Object.keys(body).length === 0) throw new TypeError("Pass notifyMessages, notifyEmails and/or notificationSound (true or false).");
  return body;
}

/** `POST /api/v1/account/verify_email` answers one of these. `sent`: a confirmation link was emailed (it lasts 24 hours);
 *  `already_verified`: nothing was sent. Clicking the emailed link is the proof the address has a reader behind it, and is by
 *  design not something an agent can do without reading that inbox. */
export type EmailVerificationResult = { sent: true; [key: string]: unknown } | { already_verified: true; [key: string]: unknown };

/** What an email-verification refusal means and what to do next. */
export type EmailVerificationFailure = "unverifiable_address" | "rate_limited" | "daily_cap" | "email_change_pending" | "refused";
