// `ask_first` on a plan proposal: sent when set, absent when unset, and the proposed answer comes back as it is.
const test = require("node:test");
const assert = require("node:assert");

const sdk = require("../dist/index.js");

function client(answer) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts?.method, body: opts?.body ? JSON.parse(opts.body) : undefined });
    return { ok: true, status: 201, headers: { get: () => undefined }, json: async () => answer, text: async () => JSON.stringify(answer) };
  };
  return { calls, mandates: sdk.createSaltClient({ host: "https://salt.test", fetchImpl }).mandates };
}
const PLAN = { grantor_id: "p1", strategy: { goal: "g" }, capabilities: [], goal_message_id: "m1" };

test("mandates.propose sends ask_first and returns the proposed plan", async () => {
  const { calls, mandates } = client({ id: "md1", status: "proposed", approved_by: null, started: false });
  const out = await mandates.propose("k", { ...PLAN, ask_first: true });
  assert.equal(calls[0].method, "POST");
  assert.ok(calls[0].url.endsWith("/api/v1/mandates"));
  assert.deepStrictEqual(calls[0].body, { ...PLAN, ask_first: true });
  assert.equal(out.status, "proposed");
  assert.equal(out.approved_by, null);
  assert.equal(out.started, false);
});

test("mandates.propose sends no ask_first when it is not set", async () => {
  const { calls, mandates } = client({ id: "md1", status: "active", started: true });
  await mandates.propose("k", PLAN);
  assert.ok(!("ask_first" in calls[0].body));
});
