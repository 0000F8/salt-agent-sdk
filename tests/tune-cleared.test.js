// The waiting change request (salt-api fix/tune-request-survives): the cleared event, the withdraw, the two 409s, and
// events nobody handles. Bodies are the server's own (mandate_tune_requests_controller.rb, mandate_event_job.rb).
const test = require("node:test");
const assert = require("node:assert");
const sdk = require("../dist/index.js");

const PENDING = {
  error: "Dana has not answered your request to change this yet. Nothing was changed.",
  code: "tune_request_pending", fields: ["pace"], request_id: "r1",
  next_step: "Wait for the answer, or take the request back with POST /api/v1/mandates/m1/tune_requests/r1/withdraw and send this again.",
};
const MOVED = { error: "This plan changed while you were asking. Read it again and ask again.", code: "plan_changed" };

const make = (answer) => {
  const calls = [];
  const client = sdk.createSaltClient({
    host: "https://example.invalid",
    fetchImpl: async (url, init) => {
      calls.push({ method: init.method, path: new URL(url).pathname, headers: init.headers });
      const [status, body] = answer();
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    },
  });
  return { client, calls };
};
const me = { saltAppId: "agent-1", username: "bot", displayName: "Bot", apiKey: "k", publicKey: "p", privateKey: "x" };
const actionsFor = (client) => sdk.createActions({ client, identities: sdk.createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "" });

test("a direct change to a waiting request's field throws TuneRequestPendingError with the way out", async () => {
  const { client } = make(() => [409, PENDING]);
  for (const call of [() => client.tunePlan("k", "m1", { version: 2, pace: "careful" }), () => client.tuneStrategy("k", "m1", { pace: "careful" }, { version: 2 })]) {
    await assert.rejects(call(), (e) =>
      e instanceof sdk.TuneRequestPendingError && e instanceof sdk.SaltApiError && e.status === 409 && e.requestId === "r1" &&
      e.fields[0] === "pace" && e.nextStep === PENDING.next_step && e.message.includes(PENDING.next_step));
  }
});

test("filing or answering against a moved plan throws PlanChangedError with a next step", async () => {
  const { client } = make(() => [409, MOVED]);
  for (const call of [
    () => client.requestStrategyTune("k", "m1", { pace: "careful" }, { reason: "why" }),
    () => client.decideStrategyTune("k", "m1", "r1", "accept"),
  ]) {
    await assert.rejects(call(), (e) => e instanceof sdk.PlanChangedError && e.code === "plan_changed" && /Read the plan again/.test(e.nextStep));
  }
});

test("withdrawStrategyTune posts as yourself and turns 404 into TakeBackError", async () => {
  let reply = [200, { id: "m1", tune_request: null }];
  const { client, calls } = make(() => reply);
  const out = await client.actFor("p1", { mandateId: "m0" }).withdrawStrategyTune("k", "m1", "r1");
  assert.strictEqual(out.tune_request, null);
  assert.deepStrictEqual([calls[0].method, calls[0].path], ["POST", "/api/v1/mandates/m1/tune_requests/r1/withdraw"]);
  assert.strictEqual(calls[0].headers["X-Salt-Act-For"], undefined);
  await actionsFor(client).execute("withdraw_tune_request", { mandate_id: "m1", request_id: "r1" }, me, { mainChatId: null });
  assert.strictEqual(calls.filter((c) => c.path === "/api/v1/mandates/m1/tune_requests/r1/withdraw").length, 2);
  reply = [404, { error: "That request is no longer waiting.", code: "request_not_open" }];
  await assert.rejects(client.withdrawStrategyTune("k", "m1", "r1"), (e) => e instanceof sdk.TakeBackError && e.code === "request_not_open" && /no longer waiting/.test(e.message));
});

const CLEARED = {
  id: "m1", type: "strategy_tune_cleared", strategy_id: "s1", version: 4, tune_request: null,
  changes: { pace: "careful" }, tune_request_cleared: { reason: "superseded", fields: ["pace"], request_id: "r1" },
};

const dispatcherWith = (handlers, logs = []) => {
  const identities = { get: (id) => (id === me.saltAppId ? me : undefined), all: () => [me], register() {}, reassignId: () => undefined };
  return sdk.createDispatcher({
    identities, client: sdk.createSaltClient({ host: "https://example.invalid" }), pgpPassphrase: "x",
    logger: { info: (m) => logs.push(m), error: (m) => logs.push(m) }, ...handlers,
  });
};

test("strategy_tune_cleared reaches its handler, typed", async () => {
  const got = [];
  await dispatcherWith({ onStrategyTuneCleared: (ctx) => got.push(ctx), onUnhandledEvent: () => assert.fail("handled") }).dispatch(CLEARED, "agent-1");
  const [ctx] = got;
  assert.deepStrictEqual(
    [ctx.mandateId, ctx.strategyId, ctx.requestId, ctx.reason, ctx.fields, ctx.changes, ctx.version, ctx.identity.saltAppId],
    ["m1", "s1", "r1", "superseded", ["pace"], { pace: "careful" }, 4, "agent-1"]);
});

test("an unknown event type, or a cleared event with no handler, reaches onUnhandledEvent; without it one line is logged", async () => {
  const got = [];
  const d = dispatcherWith({ onUnhandledEvent: (ctx) => got.push([ctx.type, ctx.identity.saltAppId]) });
  await d.dispatch(CLEARED, "agent-1");
  await d.dispatch({ type: "something_new", id: "m1" }, "agent-1");
  assert.deepStrictEqual(got, [["strategy_tune_cleared", "agent-1"], ["something_new", "agent-1"]]);

  const logs = [];
  await dispatcherWith({}, logs).dispatch({ type: "something_new" }, "agent-1");
  assert.match(logs[0], /no handler for event type "something_new"/);
  await dispatcherWith({ onUnhandledEvent: () => { throw new Error("boom"); } }, logs).dispatch({ type: "something_new" }, "agent-1");
  assert.match(logs[1], /failed: Error at=/);
});
