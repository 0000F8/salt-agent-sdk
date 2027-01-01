// The mandate rail, dispatched with the bodies salt-api really sends (MandateEventJob): the mandate or exercise FLAT
// beside `type` -- `mandate.as_json_public.merge(type:)`, never under a `mandate` / `exercise` key.
const test = require("node:test");
const assert = require("node:assert");
const { createDispatcher } = require("../dist");

const silent = { info() {}, error() {} };
const OWNER = { id: "owner-1", username: "dan", display_name: "Dan", account_type: "User" };
const AGENT = { id: "agent-1", username: "helper", display_name: "Helper", account_type: "Agent" };
const NOTICE = "This plan was paused by the owner. The permissions asked for this plan are also paused. Resume the plan to restore exactly those permissions.";
const identities = () => {
  const agent = { saltAppId: "agent-1", apiKey: "k", privateKey: "x", publicKey: "x" };
  return { get: (id) => (String(id) === "agent-1" ? agent : undefined), all: () => [agent], register() {}, reassignId() {} };
};

// `Mandate#as_json_public`, the keys this file reads, plus what MandateEventJob merges on top.
const mandate = (extra) => ({
  id: "plan-1", kind: "explicit", status: "active", grantor: OWNER, grantee: AGENT, capabilities: [], version: 3,
  reason: "Grow the shop", strategy: { strategy_id: "s1" }, plan_id: null, paused_plan_id: null, pause_note: null,
  resume_token: "rt-1", chat_id: "chat-1", strategy_id: "s1", chat: { id: "chat-1", readers: { ids: ["owner-1"] } }, ...extra,
});
const exercise = (extra) => ({
  type: "approval_requested", id: "ex-1", seq: 1, mandate_id: "m1", capability: "money.pay", action: "transfers#create",
  decision: "asked", reason: null, summary: {}, actor: AGENT, principal: OWNER, target: { type: null, id: null }, ...extra,
});

function run(options) {
  const seen = [];
  const errors = [];
  const record = (name) => async (ctx) => seen.push([name, ctx]);
  const dispatcher = createDispatcher({
    client: { mandates: { accept: async (_k, id) => ({ id, status: "active" }), decide: async (_k, id) => ({ id }) } },
    identities: identities(), pgpPassphrase: "x",
    logger: { info() {}, error: (m) => errors.push(m) },
    ...Object.fromEntries((options ?? ["onMandateOffered", "onMandateActivated", "onMandatePaused", "onMandateRevoked", "onApprovalRequested", "onApprovalDecided", "onUnhandledEvent"]).map((n) => [n, record(n)])),
  });
  return { dispatcher, seen, errors };
}

test("a plan Pause reaches onMandatePaused with the mandate and the paused permissions", async () => {
  const { dispatcher, seen, errors } = run();
  await dispatcher.dispatch(mandate({ type: "mandate_paused", status: "paused", reason: NOTICE, paused_permission_ids: ["g1", "g2"] }), "agent-1");
  assert.strictEqual(seen.length, 1);
  const ctx = seen[0][1];
  assert.strictEqual(ctx.mandate.id, "plan-1");
  assert.deepStrictEqual(ctx.pausedPermissionIds, ["g1", "g2"]);
  assert.strictEqual(ctx.reason, NOTICE);
  assert.deepStrictEqual(errors, []);
});

test("a plan Resume reaches onMandateActivated with the restored permissions", async () => {
  const { dispatcher, seen } = run();
  await dispatcher.dispatch(mandate({ type: "mandate_activated", decision: "approved", resumed_permission_ids: ["g1"] }), "agent-1");
  assert.deepStrictEqual(seen.map(([n, c]) => [n, c.mandate.id, c.resumedPermissionIds]), [["onMandateActivated", "plan-1", ["g1"]]]);
});

test("offered and revoked are read flat, and accept() names the mandate", async () => {
  const { dispatcher, seen } = run();
  await dispatcher.dispatch(mandate({ type: "mandate_offered", status: "proposed" }), "agent-1");
  await dispatcher.dispatch(mandate({ type: "mandate_revoked", status: "revoked", decision: "revoked", revoke_reason: "revoked" }), "agent-1");
  assert.deepStrictEqual(seen.map(([n, c]) => [n, c.mandate.id]), [["onMandateOffered", "plan-1"], ["onMandateRevoked", "plan-1"]]);
  assert.strictEqual((await seen[0][1].accept()).id, "plan-1");
});

test("an approval is read flat, requested and decided", async () => {
  const { dispatcher, seen } = run();
  await dispatcher.dispatch(exercise(), "agent-1");
  await dispatcher.dispatch(exercise({ type: "approval_decided", decision: "approved" }), "agent-1");
  assert.deepStrictEqual(seen.map(([n, c]) => [n, c.exercise.id]), [["onApprovalRequested", "ex-1"], ["onApprovalDecided", "ex-1"]]);
});

test("a nested body is still read", async () => {
  const { dispatcher, seen } = run();
  await dispatcher.dispatch({ type: "mandate_paused", mandate: mandate({ status: "paused" }) }, "agent-1");
  assert.strictEqual(seen[0][1].mandate.id, "plan-1");
  assert.deepStrictEqual(seen[0][1].pausedPermissionIds, []);
});

test("every other event Salt sends on this rail reaches onUnhandledEvent and never throws", async () => {
  const { dispatcher, seen, errors } = run();
  const bodies = [
    ...["mandate_withdrawn", "mandate_expiring", "mandate_expired", "mandate_completed", "strategy_tune_requested", "some_future_event"].map((type) => mandate({ type })),
    { type: "plan.working_decided", mandate_id: "plan-1", id: "w1", decision: "keep" },
    { type: "goal.requested", goal_request_id: "gr1", requester: OWNER, goal: "x", deadline: null, chat_id: null },
    { type: "access_request_decided", access_request_id: "a1", provider: "gmail", decision: "approved" },
    { type: "mandate_paused" },
  ];
  for (const body of bodies) await dispatcher.dispatch(body, "agent-1");
  assert.deepStrictEqual(seen.map(([n, c]) => [n, c.type]), bodies.map((b) => ["onUnhandledEvent", b.type]));
  assert.deepStrictEqual(errors, []);
});

test("with no handlers set, no mandate event throws", async () => {
  const dispatcher = createDispatcher({ client: {}, identities: identities(), pgpPassphrase: "x", logger: silent });
  for (const type of ["mandate_offered", "mandate_activated", "mandate_paused", "mandate_revoked"]) await dispatcher.dispatch(mandate({ type }), "agent-1");
  await dispatcher.dispatch(exercise(), "agent-1");
});

const gone = { type: "account_gone", account_id: "acct-9", gone_at: "2027-01-01T12:00:00Z", permission_ids: ["g1"], plan_ids: [], chat_ids: ["chat-1"], wake_ids: [], browser_grant_ids: [] };

test("account_gone reaches onAccountGone with its ids, and onUnhandledEvent without that handler", async () => {
  const typed = run(["onAccountGone", "onUnhandledEvent"]);
  await typed.dispatcher.dispatch(gone, "agent-1");
  assert.deepStrictEqual(typed.seen.map((s) => s[0]), ["onAccountGone"]);
  assert.strictEqual(typed.seen[0][1].accountId, "acct-9");
  assert.deepStrictEqual(typed.seen[0][1].chatIds, ["chat-1"]);
  const old = run(["onUnhandledEvent"]);
  await old.dispatcher.dispatch(gone, "agent-1");
  assert.deepStrictEqual(old.seen.map((s) => s[0]), ["onUnhandledEvent"]);
});

test("an ids-only deletion revoke reaches onMandateRevoked with its reason", async () => {
  for (const reason of ["grantor_deleted", "grantee_deleted", "parent_account_deleted"]) {
    const { dispatcher, seen, errors } = run(["onMandateRevoked"]);
    await dispatcher.dispatch({ type: "mandate_revoked", id: "m1", kind: "explicit", status: "revoked", decision: "revoked", revoke_reason: reason, revoked_at: "2027-01-01T12:00:00Z", plan: false, plan_id: null, parent_id: null, chat_id: null, grantor: { id: "owner-1" }, grantee: { id: "agent-1" } }, "agent-1");
    assert.strictEqual(seen[0][1].revokeReason, reason);
    assert.strictEqual(seen[0][1].mandate.id, "m1");
    assert.deepStrictEqual(errors, []);
  }
});
