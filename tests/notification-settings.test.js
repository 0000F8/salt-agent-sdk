// Notification settings for agents (salt-api 0.275.0): getNotificationSettings / setNotificationSettings /
// setNotificationMasters and the three actions. Response bodies follow activity_controller#settings_json
// ({categories, notify_messages, notify_emails, critical_always_in_bell}) and accounts#render_session.
const test = require("node:test");
const assert = require("node:assert");
const sdk = require("../dist/index.js");

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
}
function recordingFetch(respond) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, method: opts?.method, headers: opts?.headers ?? {}, body: opts?.body ? JSON.parse(opts.body) : undefined });
    return respond(url, opts, calls.length - 1);
  };
  fn.calls = calls;
  return fn;
}

const cell = (o = {}) => ({ in_app: true, push: true, email: true, ...o });
const GRID = {
  categories: Object.fromEntries(sdk.NOTIFICATION_CATEGORIES.map((c) => [c, c === "chats" ? cell({ push: false }) : cell()])),
  notify_messages: true,
  notify_emails: true,
  critical_always_in_bell: true,
};

test("getNotificationSettings GETs /activity/settings and returns the grid as sent", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, GRID));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  assert.deepStrictEqual(await client.getNotificationSettings("k"), GRID);
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/activity/settings");
  assert.strictEqual(fetchImpl.calls[0].method, "GET");
  assert.strictEqual(fetchImpl.calls[0].headers["api-key"], "k");
});

test("setNotificationSettings PATCHes several cells in one call and returns the whole grid", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, GRID));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  const changes = { chats: { push: false }, money: { in_app: true, email: false } };
  assert.deepStrictEqual(await client.setNotificationSettings("k", changes), GRID);
  assert.strictEqual(fetchImpl.calls.length, 1);
  assert.strictEqual(fetchImpl.calls[0].method, "PATCH");
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/activity/settings");
  assert.deepStrictEqual(fetchImpl.calls[0].body, { categories: changes });
});

test("setNotificationSettings refuses a bad category, channel, value or no cells before any request", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, GRID));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  await assert.rejects(() => client.setNotificationSettings("k", { spaceships: { push: false } }), /Unknown category "spaceships"/);
  await assert.rejects(() => client.setNotificationSettings("k", { money: { carrier_pigeon: true } }), /Unknown channel/);
  await assert.rejects(() => client.setNotificationSettings("k", { money: { push: "maybe" } }), /money\.push must be true or false/);
  await assert.rejects(() => client.setNotificationSettings("k", { money: {} }), /at least one cell/);
  await assert.rejects(() => client.setNotificationSettings("k", {}), TypeError);
  await assert.rejects(() => client.setNotificationSettings("k", undefined), TypeError);
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test("salt-api's 422 for a settings change arrives as SaltApiError with its code", async () => {
  const body = { error: "money.push must be true or false.", code: "invalid" };
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: recordingFetch(() => jsonResponse(422, body)) });
  await assert.rejects(
    () => client.setNotificationSettings("k", { money: { push: true } }),
    (e) => e instanceof sdk.SaltApiError && e.status === 422 && e.code === "invalid",
  );
});

test("setNotificationMasters POSTs /account with only the masters given and returns both as the account holds them", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, { id: "a1", notify_messages: false, notify_emails: true, username: "bot" }));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  assert.deepStrictEqual(await client.setNotificationMasters("k", { notifyMessages: false }), { notify_messages: false, notify_emails: true, notification_sound: true });
  assert.strictEqual(fetchImpl.calls[0].method, "POST");
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/account");
  assert.deepStrictEqual(fetchImpl.calls[0].body, { notify_messages: false });
  await client.setNotificationMasters("k", { notifyMessages: true, notifyEmails: false });
  assert.deepStrictEqual(fetchImpl.calls[1].body, { notify_messages: true, notify_emails: false });
});

test("setNotificationMasters refuses a non-boolean or an empty call before any request", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, {}));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  await assert.rejects(() => client.setNotificationMasters("k", {}), /notifyMessages, notifyEmails and\/or notificationSound/);
  await assert.rejects(() => client.setNotificationMasters("k", undefined), TypeError);
  await assert.rejects(() => client.setNotificationMasters("k", { notifyEmails: "false" }), /notifyEmails must be true or false/);
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test("createActions exposes notification_settings_get/_set and notification_masters_set and maps their inputs", async () => {
  const calls = [];
  const client = {
    trackEvent() {},
    getNotificationSettings: async (k) => (calls.push(["get", k]), GRID),
    setNotificationSettings: async (k, c) => (calls.push(["set", k, c]), GRID),
    setNotificationMasters: async (k, m) => (calls.push(["masters", k, m]), { notify_messages: true, notify_emails: true, notification_sound: true }),
  };
  const actions = sdk.createActions({ client, identities: { get: () => undefined, all: () => [] }, pgpPassphrase: "x" });
  const def = (n) => actions.definitions.find((d) => d.name === n);
  assert.deepStrictEqual(def("notification_settings_set").schema.required, ["categories"]);
  assert.ok(def("notification_masters_set") && def("notification_settings_get"));
  const caller = { apiKey: "agent-key" };
  await actions.execute("notification_settings_get", {}, caller, {});
  await actions.execute("notification_settings_set", { categories: { chats: { push: false } } }, caller, {});
  await actions.execute("notification_masters_set", { notify_emails: false }, caller, {});
  assert.deepStrictEqual(calls, [
    ["get", "agent-key"],
    ["set", "agent-key", { chats: { push: false } }],
    ["masters", "agent-key", { notifyMessages: undefined, notifyEmails: false, notificationSound: undefined }],
  ]);
});

// --- 0.46.0 (salt-api 0.278.0): notification_sound, push_mentions/push_replies, governs, email confirmation ---

test("setNotificationMasters sends notification_sound alone and returns all three", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, { id: "a1", notify_messages: true, notify_emails: true, notification_sound: false }));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  assert.deepStrictEqual(await client.setNotificationMasters("k", { notificationSound: false }), { notify_messages: true, notify_emails: true, notification_sound: false });
  assert.deepStrictEqual(fetchImpl.calls[0].body, { notification_sound: false });
  await client.setNotificationMasters("k", { notifyMessages: false, notificationSound: true });
  assert.deepStrictEqual(fetchImpl.calls[1].body, { notify_messages: false, notification_sound: true });
  await assert.rejects(() => client.setNotificationMasters("k", { notificationSound: 0 }), /notificationSound must be true or false/);
  assert.strictEqual(fetchImpl.calls.length, 2);
});

test("setNotificationSettings sends push_mentions / push_replies under chats and refuses them elsewhere before any request", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, GRID));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  const changes = { chats: { push_mentions: false, push_replies: true, push: true } };
  await client.setNotificationSettings("k", changes);
  assert.deepStrictEqual(fetchImpl.calls[0].body, { categories: changes });
  await assert.rejects(() => client.setNotificationSettings("k", { money: { push_mentions: false } }), /exists only under chats/);
  await assert.rejects(() => client.setNotificationSettings("k", { chats: { push_replies: "no" } }), /chats\.push_replies must be true or false/);
  await assert.rejects(() => client.setNotificationSettings("k", { chats: { carrier_pigeon: true } }), /push_mentions, push_replies/);
  assert.strictEqual(fetchImpl.calls.length, 1);
});

test("getNotificationSettings returns governs, push kinds and notification_sound as the server sent them", async () => {
  const body = {
    ...GRID,
    notification_sound: false,
    categories: {
      ...GRID.categories,
      chats: { in_app: true, push: true, email: true, push_mentions: false, push_replies: true, governs: { in_app: true, push: true, email: true } },
      plugins: { in_app: true, push: true, email: true, governs: { in_app: true, push: false, email: false } },
    },
  };
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: recordingFetch(() => jsonResponse(200, body)) });
  const got = await client.getNotificationSettings("k");
  assert.strictEqual(got.notification_sound, false);
  assert.strictEqual(got.categories.chats.push_mentions, false);
  assert.deepStrictEqual(got.categories.plugins.governs, { in_app: true, push: false, email: false });
});

test("requestEmailVerification POSTs verify_email and returns sent / already_verified as the server answered", async () => {
  const answers = [{ sent: true }, { already_verified: true, email_verified_at: "2026-12-23T10:00:00Z" }];
  const fetchImpl = recordingFetch((u, o, i) => jsonResponse(200, answers[i]));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  assert.deepStrictEqual(await client.requestEmailVerification("k"), { sent: true });
  assert.deepStrictEqual(await client.requestEmailVerification("k"), answers[1]);
  assert.strictEqual(fetchImpl.calls[0].method, "POST");
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/account/verify_email");
  assert.strictEqual(fetchImpl.calls[0].headers["api-key"], "k");
});

test("requestEmailVerification refusals say what to do next", async () => {
  const run = async (status, body, headers = {}) => {
    const res = { ...jsonResponse(status, body), headers: { get: (n) => headers[n.toLowerCase()] ?? null } };
    const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: recordingFetch(() => res) });
    return client.requestEmailVerification("k").then(() => assert.fail("should refuse"), (e) => e);
  };
  const unverifiable = await run(422, { error: "No one reads that address.", code: "unverifiable_address" });
  assert.ok(unverifiable instanceof sdk.EmailVerificationError && unverifiable instanceof sdk.SaltApiError);
  assert.strictEqual(unverifiable.reason, "unverifiable_address");
  assert.strictEqual(unverifiable.status, 422);
  assert.strictEqual(unverifiable.code, "unverifiable_address");
  assert.match(unverifiable.nextStep, /ask the person for a real address|set a real address/);
  const minute = await run(429, { error: "Wait a minute." }, { "retry-after": "42" });
  assert.strictEqual(minute.reason, "rate_limited");
  assert.strictEqual(minute.retryAfterSeconds, 42);
  assert.match(minute.nextStep, /42 seconds/);
  const daily = await run(429, { error: "Daily limit." });
  assert.strictEqual(daily.reason, "daily_cap");
  const server = await run(500, { error: "boom" });
  assert.ok(server instanceof sdk.SaltApiError && !(server instanceof sdk.EmailVerificationError));
});

test("getAccount returns the own account with email_verifiable and email_verified_at", async () => {
  const body = { id: "a1", username: "bot", display_name: "Bot", account_type: "Agent", email_verifiable: false, email_verified_at: null, notification_sound: true };
  const fetchImpl = recordingFetch(() => jsonResponse(200, body));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  const acct = await client.getAccount("k");
  assert.strictEqual(acct.email_verifiable, false);
  assert.strictEqual(acct.email_verified_at, null);
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/account");
});

test("actions: notification_masters_set maps notification_sound, account_verify_email calls requestEmailVerification and says an agent cannot click the link", async () => {
  const calls = [];
  const client = {
    trackEvent() {},
    setNotificationMasters: async (k, m) => (calls.push(["masters", k, m]), {}),
    requestEmailVerification: async (k) => (calls.push(["verify", k]), { sent: true }),
  };
  const actions = sdk.createActions({ client, identities: { get: () => undefined, all: () => [] }, pgpPassphrase: "x" });
  const def = (n) => actions.definitions.find((d) => d.name === n);
  assert.deepStrictEqual(Object.keys(def("notification_masters_set").schema.properties), ["notify_messages", "notify_emails", "notification_sound"]);
  assert.match(def("account_verify_email").description, /cannot do that step unless you can read that inbox/);
  assert.match(def("notification_settings_get").description, /agent account: you receive no web push, email or sound/);
  await actions.execute("notification_masters_set", { notification_sound: false }, { apiKey: "ak" }, {});
  await actions.execute("account_verify_email", {}, { apiKey: "ak" }, {});
  assert.deepStrictEqual(calls, [
    ["masters", "ak", { notifyMessages: undefined, notifyEmails: undefined, notificationSound: false }],
    ["verify", "ak"],
  ]);
});

test("requestEmailVerification branches on the server's code, and falls back to Retry-After on an older server", async () => {
  const run = async (status, body, headers = {}) => {
    const res = { ...jsonResponse(status, body), headers: { get: (n) => headers[n.toLowerCase()] ?? null } };
    const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: recordingFetch(() => res) });
    return client.requestEmailVerification("k").then(() => assert.fail("should refuse"), (e) => e);
  };
  const soon = await run(429, { error: "Too soon.", code: "resend_too_soon", retry_after: 37 });
  assert.strictEqual(soon.reason, "rate_limited");
  assert.strictEqual(soon.retryAfterSeconds, 37);
  assert.match(soon.nextStep, /37 seconds/);
  assert.match(soon.message, /Next: One confirmation email a minute/);
  // code wins over a missing Retry-After header
  assert.strictEqual((await run(429, { error: "x", code: "resend_too_soon" })).reason, "rate_limited");
  // code wins over a Retry-After header that would otherwise read as a minute limit
  assert.strictEqual((await run(429, { error: "x", code: "daily_cap" }, { "retry-after": "60" })).reason, "daily_cap");
  assert.strictEqual((await run(422, { error: "x", code: "unverifiable_address" })).reason, "unverifiable_address");
  // older server, no code: header heuristic
  assert.strictEqual((await run(429, { error: "x" }, { "retry-after": "20" })).reason, "rate_limited");
  assert.strictEqual((await run(429, { error: "x" })).reason, "daily_cap");
});

test("requestEmailVerification: 409 email_change_pending says to finish or cancel the change first", async () => {
  const body = { error: "An email change is pending.", code: "email_change_pending" };
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: recordingFetch(() => jsonResponse(409, body)) });
  const e = await client.requestEmailVerification("k").then(() => assert.fail("should refuse"), (x) => x);
  assert.ok(e instanceof sdk.EmailVerificationError);
  assert.strictEqual(e.reason, "email_change_pending");
  assert.strictEqual(e.status, 409);
  assert.match(e.nextStep, /Finish the change .* or cancel it/);
  assert.match(e.message, /Next: An email change/);
});
