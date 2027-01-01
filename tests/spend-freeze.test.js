"use strict";
// Freeze and unfreeze against Salt's real answer shapes (0.300.11 and the coming API that ignores `frozen: false`
// beside `rules`). `frozen` is never sent beside rules, and `ok` follows the answer.
const test = require("node:test");
const assert = require("node:assert");
const sdk = require("..");

function fakeSalt(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ method: init.method, path: new URL(url).pathname, actFor: init.headers["X-Salt-Act-For"], body: init.body ? JSON.parse(init.body) : undefined });
    const { status = 200, body } = answer;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  const identity = { saltAppId: "me", apiKey: "k" };
  const actions = sdk.createActions({ client, identities: {}, pgpPassphrase: "", publicWebhookUrl: "" });
  const run = (name, input) => actions.execute(name, input, identity, { depth: 0, mainChatId: null });
  return { calls, client, run };
}
const rules = [{ chain: "ethereum", period: "monthly", budget_amount: "1.0", spent_this_period: "0.0", remaining: "1.0" }];

test("your own account uses the freeze verbs, with no body", async () => {
  const s = fakeSalt({ body: { frozen: true, rules } });
  assert.deepStrictEqual(await s.client.freezeSpending("k"), { frozen: true, rules });
  assert.deepStrictEqual(s.calls, [{ method: "POST", path: "/api/v1/spending_policy/freeze", actFor: undefined, body: undefined }]);
});

test("an agent you govern or guard uses that agent's verbs", async () => {
  const s = fakeSalt({ body: { frozen: false, rules } });
  await s.client.unfreezeSpending("k", "a1");
  assert.deepStrictEqual([s.calls[0].method, s.calls[0].path, s.calls[0].body], ["POST", "/api/v1/agents/a1/spending_policy/unfreeze", undefined]);
});

test("acting for someone sends frozen alone on the policy", async () => {
  const s = fakeSalt({ body: { frozen: true, rules } });
  await s.client.actFor("p1").freezeSpending("k", "a1");
  assert.deepStrictEqual(s.calls, [{ method: "PUT", path: "/api/v1/agents/a1/spending_policy", actFor: "p1", body: { frozen: true } }]);
});

test("the action says ok only when the answer shows it", async () => {
  assert.deepStrictEqual(await fakeSalt({ body: { frozen: false, rules } }).run("unfreeze_spending", {}), { ok: true, frozen: false, rules });
  const held = await fakeSalt({ body: { frozen: true, rules } }).run("unfreeze_spending", { agent_id: "a1" });
  assert.strictEqual(held.ok, false);
  assert.match(held.next_step, /Still frozen/);
  const notTaken = await fakeSalt({ body: { frozen: false, rules } }).run("freeze_spending", {});
  assert.strictEqual(notTaken.ok, false);
});

test("a refusal is words with the answer's next step", async () => {
  const body = { error: "Spending is frozen, and only whoever froze it, its owner or its guardian can lift it.", code: "not_yours_to_lift", next_step: "Ask them." };
  assert.deepStrictEqual(await fakeSalt({ status: 403, body }).run("unfreeze_spending", {}), { ok: false, error: body.error, code: body.code, next_step: "Ask them." });
  const delegate = await fakeSalt({ status: 403, body: { error: "Only the owner can resume a paused agent." } }).run("unfreeze_spending", { agent_id: "a1" });
  assert.match(delegate.next_step, /its owner or its guardian/);
  await assert.rejects(() => fakeSalt({ status: 500, body: { error: "boom" } }).run("unfreeze_spending", {}));
});
