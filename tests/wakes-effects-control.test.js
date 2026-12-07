// M3: client.wakes, client.effects, client.roomControl, the createActions entries and the wake envelope handler.
// Each assertion is the exact method, path and body public/openapi.json states for the route.
const test = require("node:test");
const assert = require("node:assert");
const sdk = require("../dist/index.js");

function make(respond = () => ({})) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: url.replace("https://salt.test", ""), method: opts?.method, body: opts?.body ? JSON.parse(opts.body) : undefined });
    const body = respond(calls.length - 1);
    return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { calls, client: sdk.createSaltClient({ host: "https://salt.test", fetchImpl }) };
}

test("wakes.create posts the snake_case body createWake states", async () => {
  const { calls, client } = make();
  await client.wakes.create("k", { chatId: "c1", agentId: "a1", inSeconds: 90, repeatEverySeconds: 60, sealedPayload: "ct", workId: "w1", supersededWorkId: "w0" });
  assert.deepStrictEqual(calls[0], { url: "/api/v1/wakes", method: "POST", body: { chat_id: "c1", agent_id: "a1", in_seconds: 90, repeat_every_seconds: 60, sealed_payload: "ct", work_id: "w1", superseded_work_id: "w0" } });
  await client.wakes.create("k", { chatId: "c1", agentId: "a1", fireAt: "2026-12-10T10:00:00Z" });
  assert.deepStrictEqual(calls[1].body, { chat_id: "c1", agent_id: "a1", fire_at: "2026-12-10T10:00:00Z" });
});

test("wakes.list, get and cancel hit listWakes, getWake, cancelWake", async () => {
  const { calls, client } = make();
  await client.wakes.list("k", { chatId: "c1", agentId: "a1", status: "active", include: "occurrences" });
  await client.wakes.list("k");
  await client.wakes.get("k", "w1");
  await client.wakes.cancel("k", "w1");
  assert.deepStrictEqual(
    calls.map((c) => `${c.method} ${c.url}`),
    ["GET /api/v1/wakes?chat_id=c1&agent_id=a1&status=active&include=occurrences", "GET /api/v1/wakes", "GET /api/v1/wakes/w1", "DELETE /api/v1/wakes/w1"]
  );
});

test("effects.record, list, get and adjudicate match recordEffect, listEffects, getEffect, adjudicateEffect", async () => {
  const { calls, client } = make();
  await client.effects.record("k", { chatId: "c1", effectKey: "post-1", channel: "x", kind: "post", state: "reported", intentCt: "ct", claimedRef: "ref" });
  await client.effects.list("k", { chatId: "c1", state: "unknown", path: "salt", queue: "adjudication", before: "e9", limit: 5 });
  await client.effects.get("k", "e1");
  await client.effects.adjudicate("k", "e1", { outcome: "resend", resendKey: "post-2", note: "ok" });
  assert.deepStrictEqual(calls[0], { url: "/api/v1/effects", method: "POST", body: { chat_id: "c1", effect_key: "post-1", channel: "x", kind: "post", state: "reported", intent_ct: "ct", claimed_ref: "ref" } });
  assert.deepStrictEqual(calls[1], { url: "/api/v1/effects?chat_id=c1&state=unknown&path=salt&queue=adjudication&before=e9&limit=5", method: "GET", body: undefined });
  assert.deepStrictEqual(calls[2], { url: "/api/v1/effects/e1", method: "GET", body: undefined });
  assert.deepStrictEqual(calls[3], { url: "/api/v1/effects/e1/adjudicate", method: "POST", body: { outcome: "resend", resend_key: "post-2", note: "ok" } });
});

test("roomControl covers chats and teams: get, patch, pause, resume, stop, steer", async () => {
  const { calls, client } = make();
  for (const [kind, base] of [["chat", "/api/v1/chats/r1/control"], ["team", "/api/v1/agent_groups/r1/control"]]) {
    calls.length = 0;
    await client.roomControl.get("k", kind, "r1");
    await client.roomControl.update("k", kind, "r1", { budgetConfig: { turns: 5 }, wakeAcl: ["a1"] });
    await client.roomControl.update("k", kind, "r1", { budgetConfig: null });
    await client.roomControl.pause("k", kind, "r1");
    await client.roomControl.resume("k", kind, "r1");
    await client.roomControl.stop("k", kind, "r1");
    await client.roomControl.steer("k", kind, "r1", "a1");
    assert.deepStrictEqual(
      calls.map((c) => [c.method, c.url, c.body]),
      [
        ["GET", base, undefined],
        ["PATCH", base, { budget_config: { turns: 5 }, wake_acl: ["a1"] }],
        ["PATCH", base, { budget_config: null }],
        ["POST", `${base}/pause`, undefined],
        ["POST", `${base}/resume`, undefined],
        ["POST", `${base}/stop`, undefined],
        ["POST", `${base}/steer`, { agent_id: "a1" }],
      ]
    );
  }
});

test("roomControl.setMediaDailyQuota patches the chat with media_daily_quota, null resets", async () => {
  const { calls, client } = make();
  await client.roomControl.setMediaDailyQuota("k", "c1", 50);
  await client.roomControl.setMediaDailyQuota("k", "c1", null);
  assert.deepStrictEqual(calls.map((c) => [c.method, c.url, c.body]), [
    ["PATCH", "/api/v1/chats/c1", { media_daily_quota: 50 }],
    ["PATCH", "/api/v1/chats/c1", { media_daily_quota: null }],
  ]);
});

function actions(client) {
  const identities = { get() {}, all: () => [], register() {}, reassignId() {} };
  return sdk.createActions({ client, identities, pgpPassphrase: "x", publicWebhookUrl: "https://agent.test/" });
}
const caller = { apiKey: "k", saltAppId: "a1", name: "n" };

test("createActions exposes wake, effect and room control actions that call the same routes", async () => {
  const { calls, client } = make();
  const a = actions(client);
  const names = a.definitions.map((d) => d.name);
  for (const n of ["wake_create", "wake_list", "wake_get", "wake_cancel", "effect_record", "effect_list", "effect_get", "effect_adjudicate", "room_control_get", "room_control_update", "room_pause", "room_resume", "room_stop", "room_steer", "room_set_media_quota"]) {
    assert.ok(names.includes(n), n);
  }
  const ctx = { depth: 0, mainChatId: "c9" };
  await a.execute("wake_create", { agent_id: "a1", in_seconds: 60 }, caller, ctx);
  await a.execute("effect_record", { effect_key: "k1", channel: "x", kind: "post" }, caller, ctx);
  await a.execute("room_pause", {}, caller, ctx);
  await a.execute("room_steer", { team_id: "t1", agent_id: "a1" }, caller, ctx);
  await a.execute("room_set_media_quota", { media_daily_quota: 30 }, caller, ctx);
  await a.execute("effect_adjudicate", { id: "e1", outcome: "no_resend" }, caller, ctx);
  assert.deepStrictEqual(
    calls.filter((c) => !/track|events/.test(c.url)).map((c) => [c.method, c.url, c.body]),
    [
      ["POST", "/api/v1/wakes", { chat_id: "c9", agent_id: "a1", in_seconds: 60 }],
      ["POST", "/api/v1/effects", { chat_id: "c9", effect_key: "k1", channel: "x", kind: "post" }],
      ["POST", "/api/v1/chats/c9/control/pause", undefined],
      ["POST", "/api/v1/agent_groups/t1/control/steer", { agent_id: "a1" }],
      ["PATCH", "/api/v1/chats/c9", { media_daily_quota: 30 }],
      ["POST", "/api/v1/effects/e1/adjudicate", { outcome: "no_resend" }],
    ]
  );
});

test("parseWakeEnvelope reads the WAKES.md envelope and refuses anything else", () => {
  const env = { type: "wake", wake_id: "w1", occurrence_seq: 3, chat_id: "c1", agent_id: "a1", fire_at: "2026-12-10T10:00:00Z", idempotency_key: "wake:w1:3", delivery_id: "d1", work_id: null, sealed_payload: "ct", chat: { id: "c1", readers: [] } };
  const w = sdk.parseWakeEnvelope(env);
  assert.strictEqual(w.idempotency_key, "wake:w1:3");
  assert.strictEqual(w.occurrence_seq, 3);
  assert.throws(() => sdk.parseWakeEnvelope({ type: "message" }));
});

test("the dispatcher hands a wake envelope to onWake with the idempotency key", async () => {
  const { client } = make();
  const seen = [];
  const identity = { apiKey: "k", saltAppId: "a1" };
  const identities = { all: () => [identity], get: (id) => (String(id) === "a1" ? identity : undefined) };
  const dispatcher = sdk.createDispatcher({ client, identities, pgpPassphrase: "x", logger: { info() {}, error() {} }, onWake: (ctx) => seen.push(ctx) });
  await dispatcher.dispatch(
    { type: "wake", wake_id: "w1", occurrence_seq: 2, chat_id: "c1", agent_id: "a1", fire_at: "2026-12-10T10:00:00Z", idempotency_key: "wake:w1:2", delivery_id: "d7", work_id: "wk", sealed_payload: "ct", chat: { id: "c1", readers: [] } },
    "a1"
  );
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].idempotencyKey, "wake:w1:2");
  assert.strictEqual(seen[0].deliveryId, "d7");
  assert.strictEqual(seen[0].wakeId, "w1");
  assert.strictEqual(seen[0].identity, identity);
  assert.strictEqual(seen[0].sealedPayload, "ct");
});

test("G28 wakes.create sends the clock repeat_rule; G50 setStateFolder patches the chat; G18 isEffectRefused", async () => {
  const { calls, client } = make();
  await client.wakes.create("k", { chatId: "c1", agentId: "a1", fireAt: "2026-12-08T20:00:00Z", repeatClock: { time: "20:00", days: ["tue"], tz: "Europe/Berlin" } });
  assert.deepStrictEqual(calls[0].body, { chat_id: "c1", agent_id: "a1", fire_at: "2026-12-08T20:00:00Z", repeat_rule: { clock: { time: "20:00", days: ["tue"], tz: "Europe/Berlin" } } });
  await client.roomControl.setStateFolder("k", "c1", "f9");
  await client.roomControl.setStateFolder("k", "c1", null);
  assert.deepStrictEqual(calls[1], { url: "/api/v1/chats/c1", method: "PATCH", body: { state_folder_id: "f9" } });
  assert.deepStrictEqual(calls[2].body, { state_folder_id: null });
  assert.strictEqual(sdk.isEffectRefused({ status: 422, code: "effect_refused" }), true);
  assert.strictEqual(sdk.isEffectRefused({ status: 409, code: "effect_refused" }), false);
  assert.strictEqual(sdk.folderFileLastActor({ uploader_id: "u1", last_replaced_by_id: "u2" }).id, "u2");
  assert.deepStrictEqual(sdk.folderFileLastActor({ uploader_id: "u1", last_replaced_by_id: null }), { id: "u1", source: "uploader" });
});

test("roomControl.listChatDelegations reads GET /chats/:id/delegations with before and limit", async () => {
  const { calls, client } = make(() => ({ chat_id: "c1", delegations: [], next_before: null }));
  await client.roomControl.listChatDelegations("k", "c1");
  await client.roomControl.listChatDelegations("k", "c1", { before: "m9", limit: 20 });
  assert.deepStrictEqual(calls.map((c) => `${c.method} ${c.url}`), ["GET /api/v1/chats/c1/delegations", "GET /api/v1/chats/c1/delegations?before=m9&limit=20"]);
});
