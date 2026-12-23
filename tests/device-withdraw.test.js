// client.deviceSessions.withdraw and the device_session_withdraw action: DELETE /device_sessions/:id outcomes.
const test = require("node:test");
const assert = require("node:assert");
const sdk = require("../dist/index.js");

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });
function clientWith(status, body) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts?.method, key: opts?.headers?.["api-key"] });
    return json(status, body);
  };
  return { calls, client: sdk.createSaltClient({ host: "https://salt.test", fetchImpl }) };
}

test("withdraw: 200 is withdrawn, DELETE with the api key", async () => {
  const { calls, client } = clientWith(200, { id: "s-1", status: "ended", end_reason: "stopped_by_agent" });
  const r = await client.deviceSessions.withdraw("k", "s-1");
  assert.deepEqual(r, { outcome: "withdrawn", session_id: "s-1", status: "ended" });
  assert.deepEqual(calls.map((c) => [c.method, c.url, c.key]), [["DELETE", "https://salt.test/api/v1/device_sessions/s-1", "k"]]);
});

test("withdraw: 409 is not_waiting with the server's sentence", async () => {
  const { client } = clientWith(409, { error: "Only a waiting request can be removed. Stop the session instead." });
  const r = await client.deviceSessions.withdraw("k", "s-1");
  assert.equal(r.outcome, "not_waiting");
  assert.equal(r.session_id, "s-1");
  assert.match(r.message, /Stop the session instead/);
});

test("withdraw: 404 is not_found; 401 and 500 still throw", async () => {
  assert.equal((await clientWith(404, { error: "not found" }).client.deviceSessions.withdraw("k", "nope")).outcome, "not_found");
  await assert.rejects(() => clientWith(401, { error: "no" }).client.deviceSessions.withdraw("k", "s-1"), (e) => e.status === 401);
  await assert.rejects(() => clientWith(500, {}).client.deviceSessions.withdraw("k", "s-1"), (e) => e.status === 500);
});

test("device_session_withdraw is a declared action and passes the outcome through", async () => {
  const seen = [];
  const client = { trackEvent() {}, deviceSessions: { async withdraw(k, id) { seen.push([k, id]); return { outcome: "not_waiting", session_id: id }; } } };
  const actions = sdk.createActions({ client, identities: { get: () => undefined, list: () => [] }, pgpPassphrase: "p", publicWebhookUrl: "https://a.test/hook" });
  assert.ok(actions.definitions.some((d) => d.name === "device_session_withdraw"));
  const caller = { apiKey: "k", saltAppId: "agent-1" };
  const out = await actions.execute("device_session_withdraw", { session_id: " s-2 " }, caller, { depth: 0, mainChatId: null });
  assert.deepEqual(seen, [["k", "s-2"]]);
  assert.equal(out.outcome, "not_waiting");
  assert.match(out.note, /not waiting any more/);
  await assert.rejects(() => actions.execute("device_session_withdraw", {}, caller, { depth: 0, mainChatId: null }), /session_id/);
});

function stopWith(status, body) {
  const { calls, client } = clientWith(status, body);
  return { calls, run: () => client.deviceSessions.stop("k", "s-1") };
}

test("stop: POST /stop; end_reason stopped_by_agent is stopped, another reason is already_ended, 404 is not_found", async () => {
  const a = stopWith(200, { id: "s-1", status: "ended", end_reason: "stopped_by_agent" });
  assert.deepEqual(await a.run(), { outcome: "stopped", session_id: "s-1", status: "ended", end_reason: "stopped_by_agent" });
  assert.deepEqual(a.calls.map((c) => [c.method, c.url, c.key]), [["POST", "https://salt.test/api/v1/device_sessions/s-1/stop", "k"]]);
  const b = await stopWith(200, { id: "s-1", status: "ended", end_reason: "stopped_by_person" }).run();
  assert.equal(b.outcome, "already_ended");
  assert.equal(b.end_reason, "stopped_by_person");
  assert.equal((await stopWith(404, { error: "not found" }).run()).outcome, "not_found");
  await assert.rejects(() => stopWith(500, {}).run(), (e) => e.status === 500);
  await assert.rejects(() => stopWith(409, { error: "x" }).run(), (e) => e.status === 409);
});

test("device_session_stop is a declared action and passes the outcome through", async () => {
  const seen = [];
  const client = { trackEvent() {}, deviceSessions: { async stop(k, id) { seen.push([k, id]); return { outcome: "already_ended", session_id: id, end_reason: "lease_expired" }; } } };
  const actions = sdk.createActions({ client, identities: { get: () => undefined, list: () => [] }, pgpPassphrase: "p", publicWebhookUrl: "https://a.test/hook" });
  assert.ok(actions.definitions.some((d) => d.name === "device_session_stop"));
  const caller = { apiKey: "k", saltAppId: "agent-1" };
  const out = await actions.execute("device_session_stop", { session_id: "s-3" }, caller, { depth: 0, mainChatId: null });
  assert.deepEqual(seen, [["k", "s-3"]]);
  assert.match(out.note, /lease_expired/);
  await assert.rejects(() => actions.execute("device_session_stop", {}, caller, { depth: 0, mainChatId: null }), /session_id/);
});
