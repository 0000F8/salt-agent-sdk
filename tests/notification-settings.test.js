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
  assert.deepStrictEqual(await client.setNotificationMasters("k", { notifyMessages: false }), { notify_messages: false, notify_emails: true });
  assert.strictEqual(fetchImpl.calls[0].method, "POST");
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/account");
  assert.deepStrictEqual(fetchImpl.calls[0].body, { notify_messages: false });
  await client.setNotificationMasters("k", { notifyMessages: true, notifyEmails: false });
  assert.deepStrictEqual(fetchImpl.calls[1].body, { notify_messages: true, notify_emails: false });
});

test("setNotificationMasters refuses a non-boolean or an empty call before any request", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, {}));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  await assert.rejects(() => client.setNotificationMasters("k", {}), /notifyMessages and\/or notifyEmails/);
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
    setNotificationMasters: async (k, m) => (calls.push(["masters", k, m]), { notify_messages: true, notify_emails: true }),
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
    ["masters", "agent-key", { notifyMessages: undefined, notifyEmails: false }],
  ]);
});
