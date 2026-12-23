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

/** `GET`/`PATCH /api/v1/activity/settings`. */
export interface NotificationSettings {
  categories: Record<NotificationCategory, NotificationCells>;
  /** Master for push (chat messages and the rest that rings a device). */
  notify_messages: boolean;
  /** Master for email (the unread digest and other mail). */
  notify_emails: boolean;
  critical_always_in_bell: boolean;
}

/** The cells to change: any categories, any channels, true or false. Only the named cells change. */
export type NotificationCellChanges = { [C in NotificationCategory]?: { [H in NotificationChannel]?: boolean } };

/** The two masters, from `POST /api/v1/account`. */
export interface NotificationMasters {
  notify_messages: boolean;
  notify_emails: boolean;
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
      if (!(NOTIFICATION_CHANNELS as readonly string[]).includes(channel)) {
        throw new TypeError(`Unknown channel "${channel}". Use one of: ${NOTIFICATION_CHANNELS.join(", ")}.`);
      }
      if (typeof value !== "boolean") throw new TypeError(`${category}.${channel} must be true or false.`);
      cells += 1;
    }
  }
  if (cells === 0) throw new TypeError("Name at least one cell to change, e.g. { chats: { push: false } }.");
  return changes as NotificationCellChanges;
}

/** Validates the masters body: at least one of the two, each a real boolean. */
export function checkMasters(input: { notifyMessages?: unknown; notifyEmails?: unknown } | undefined): { notify_messages?: boolean; notify_emails?: boolean } {
  const body: { notify_messages?: boolean; notify_emails?: boolean } = {};
  for (const [key, field, value] of [
    ["notifyMessages", "notify_messages", input?.notifyMessages],
    ["notifyEmails", "notify_emails", input?.notifyEmails],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new TypeError(`${key} must be true or false.`);
    body[field] = value;
  }
  if (Object.keys(body).length === 0) throw new TypeError("Pass notifyMessages and/or notifyEmails (true or false).");
  return body;
}
