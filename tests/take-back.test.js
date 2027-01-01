const test = require("node:test");
const assert = require("node:assert");
const sdk = require("../dist/index.js");

const make = (answer) => {
  const calls = [];
  const client = sdk.createSaltClient({
    host: "https://example.invalid",
    fetchImpl: async (url, init) => {
      calls.push({ method: init.method, path: new URL(url).pathname, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      const [status, body] = answer();
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    },
  });
  return { client, calls };
};

test("withdraw and cancel post as yourself, even from an actFor client", async () => {
  const { client, calls } = make(() => [200, { id: "x", status: "withdrawn" }]);
  for (const c of [client, client.actFor("p1", { mandateId: "m0" })]) {
    await c.mandates.withdraw("k", "m1");
    await c.accessRequests.withdraw("k", "a1");
    await c.cancelTransferRequest("k", "t1");
  }
  assert.deepStrictEqual(calls.slice(0, 3).map((c) => [c.method, c.path, c.body]), [
    ["POST", "/api/v1/mandates/m1/withdraw", undefined],
    ["POST", "/api/v1/access_requests/a1/withdraw", undefined],
    ["PATCH", "/api/v1/transfer_requests/t1", { status: "Cancelled" }],
  ]);
  for (const call of calls) {
    assert.strictEqual(call.headers["api-key"], "k");
    assert.strictEqual(call.headers["X-Salt-Act-For"], undefined);
    assert.strictEqual(call.headers["X-Salt-Mandate"], undefined);
  }
});

test("a refusal says what to do next: Salt's sentence when sent, ours otherwise", async () => {
  let reply = [409, { error: "This was already answered (active).", code: "already_decided", next_step: "Only the person can end it." }];
  const { client } = make(() => reply);
  await assert.rejects(client.mandates.withdraw("k", "m1"), (e) => e instanceof sdk.TakeBackError && e.code === "already_decided" && e.nextStep === "Only the person can end it.");
  reply = [404, { error: "Not found." }];
  await assert.rejects(client.accessRequests.withdraw("k", "a1"), (e) => e.status === 404 && /agent that asked/.test(e.message));
  reply = [409, { error: "This request was already completed." }];
  await assert.rejects(client.cancelTransferRequest("k", "t1"), /already completed\. Only a Pending request/);
});

test("report_job says to stop when a stop was asked, and not once the job is closed", async () => {
  let item = { state: "running", stop_requested_at: "2027-01-01T00:00:00Z", stop_requested_by: "u1" };
  const { client } = make(() => [200, { item }]);
  const actions = sdk.createActions({ client, identities: sdk.createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "" });
  const me = { saltAppId: "1", username: "bot", displayName: "Bot", apiKey: "k", publicKey: "p", privateKey: "x" };
  const report = () => actions.execute("report_job", { ref: "j", state: item.state }, me, { mainChatId: "c1" });
  assert.match((await report()).next_step, /report the job as stopped/);
  assert.strictEqual((await report()).item.stop_requested_by, "u1");
  item = { ...item, state: "stopped" };
  assert.strictEqual((await report()).next_step, undefined);
  item = { state: "running", stop_requested_at: null };
  assert.strictEqual((await report()).next_step, undefined);
});
