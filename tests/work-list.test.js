// Your work (workList.ts). Response shapes follow salt-api feat/work-route: WorkController, WorkFeed#item_json and its error envelope.
const test = require("node:test");
const assert = require("node:assert");

const sdk = require("../dist/index.js");

const ITEM = { kind: "job", ref: "job-1", parent: null, chat_id: "c1", agent: { id: "a1", username: "scout", display_name: "Scout" }, owner_id: "u1", title: null, state: "running", needs: null, progress: { step: 1, of: 3 }, started_at: "2026-12-31T10:00:00.000Z", updated_at: "2026-12-31T11:00:00.000Z", closed_at: null, url: "/work/job/job-1", chat_url: "/chats/c1" };

function make(answer = () => [200, {}]) {
  const calls = [];
  const client = sdk.createSaltClient({
    host: "http://salt.test",
    fetchImpl: async (url, init) => {
      const path = url.replace("http://salt.test", "");
      calls.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined, key: init.headers["api-key"] });
      const [status, payload] = answer(path);
      return { ok: status < 300, status, headers: { get: () => null }, json: async () => payload, text: async () => "" };
    },
  });
  return { calls, client };
}

const actionsFor = (client) => sdk.createActions({ client, identities: {}, pgpPassphrase: "", publicWebhookUrl: "" });
const me = { apiKey: "k", saltAppId: "a1" };

test("reportWork PUTs ids and states only, and leaves out what was not given", async () => {
  const { calls, client } = make(() => [201, { item: ITEM }]);
  await client.reportWork("k", "job-1", { chatId: "c1", state: "running", parent: { kind: "plan", ref: "p1" }, progress: { step: 1, of: 3 }, startedAt: new Date("2026-12-31T10:00:00Z") });
  await client.reportWork("k", "job:1.b", { chatId: "c1", state: "done" });
  assert.deepStrictEqual(calls[0], { method: "PUT", path: "/api/v1/work/job/job-1", key: "k", body: { chat_id: "c1", state: "running", parent: { kind: "plan", ref: "p1" }, progress: { step: 1, of: 3 }, started_at: "2026-12-31T10:00:00.000Z" } });
  assert.deepStrictEqual(calls[1].body, { chat_id: "c1", state: "done" });
  assert.strictEqual(calls[1].path, "/api/v1/work/job/job%3A1.b");
});

test("reportWork refuses a bad ref, state or progress before any request", async () => {
  const { calls, client } = make();
  for (const [ref, params] of [["a/b", { chatId: "c1", state: "running" }], ["j", { chatId: "c1", state: "waiting" }], ["j", { chatId: "", state: "done" }], ["j", { chatId: "c1", state: "running", progress: { step: 4, of: 3 } }]]) {
    await assert.rejects(client.reportWork("k", ref, params), TypeError);
  }
  assert.strictEqual(calls.length, 0);
});

test("a job ref is the agent's own: getWorkItem takes agentId to pick one", async () => {
  const { calls, client } = make(() => [200, { item: ITEM }]);
  await client.getWorkItem("k", "job", "job-1", { agentId: "a1" });
  await actionsFor(client).execute("get_work_item", { kind: "job", ref: "job-1", agent_id: "a2" }, me, {});
  assert.deepStrictEqual(calls.map((c) => c.path).filter((p) => p.startsWith("/api/v1/work")), ["/api/v1/work/job/job-1?agent_id=a1", "/api/v1/work/job/job-1?agent_id=a2"]);
});

test("a Salt without the route answers a plain 404 SaltApiError", async () => {
  const { client } = make(() => [404, { error: "Not found" }]);
  await assert.rejects(client.reportWork("k", "job-1", { chatId: "c1", state: "running" }), (err) => err.status === 404);
});

test("listWork and getWorkItem read with the filters given", async () => {
  const { calls, client } = make(() => [200, { items: [ITEM], next_cursor: null, counts: {} }]);
  await client.listWork("k");
  await client.listWork("k", { state: "all", chatId: "c1", agentId: "a1", cursor: "x y" });
  await client.getWorkItem("k", "team_goal", "g1");
  assert.deepStrictEqual(calls.map((c) => c.path), ["/api/v1/work", "/api/v1/work?state=all&chat_id=c1&agent_id=a1&cursor=x+y", "/api/v1/work/team_goal/g1"]);
  await assert.rejects(client.getWorkItem("k", "mandate", "g1"), TypeError);
  await assert.rejects(client.listWork("k", { state: "live" }), TypeError);
});

test("actions: list_work, get_work_item and report_job, defaulting to the current chat", async () => {
  const { calls, client } = make(() => [200, { item: ITEM }]);
  const actions = actionsFor(client);
  const names = actions.definitions.map((d) => d.name);
  for (const name of ["list_work", "get_work_item", "report_job"]) assert.ok(names.includes(name), name);
  await actions.execute("report_job", { ref: "job-1", state: "needs_you" }, me, { mainChatId: "c9" });
  await actions.execute("list_work", { state: "closed" }, me, {});
  await actions.execute("get_work_item", { kind: "job", ref: "job-1" }, me, {});
  const work = calls.filter((c) => c.path.startsWith("/api/v1/work"));
  assert.deepStrictEqual(work.map((c) => c.path), ["/api/v1/work/job/job-1", "/api/v1/work?state=closed", "/api/v1/work/job/job-1"]);
  assert.deepStrictEqual(work[0].body, { chat_id: "c9", state: "needs_you" });
  await assert.rejects(actions.execute("report_job", { ref: "job-1", state: "done" }, me, {}), /chat_id/);
});

test("stopWork posts the stop, with agentId, and answers requested or already_over", async () => {
  const { calls, client } = make((path) => (path.includes("job-2") ? [200, { item: ITEM, stop: "already_over" }] : [202, { item: ITEM, stop: "requested" }]));
  assert.strictEqual((await client.stopWork("k", "job-1", { agentId: "a1" })).stop, "requested");
  assert.strictEqual((await client.stopWork("k", "job-2")).stop, "already_over");
  await actionsFor(client).execute("stop_work_item", { ref: "job-1" }, me, {});
  assert.deepStrictEqual(calls.filter((c) => c.path.startsWith("/api/v1/work")).map((c) => [c.method, c.path]),
    [["POST", "/api/v1/work/job/job-1/stop?agent_id=a1"], ["POST", "/api/v1/work/job/job-2/stop"], ["POST", "/api/v1/work/job/job-1/stop"]]);
  await assert.rejects(client.stopWork("k", "a/b"), TypeError);
});

test("a refused stop is a WorkStopError that says what to do next", async () => {
  for (const [status, code] of [[409, "not_stoppable"], [404, "not_found"]]) {
    const { client } = make(() => [status, { error: "No.", code, next_step: "Answer the card." }]);
    await assert.rejects(client.stopWork("k", "paid-1"), (err) => err instanceof sdk.WorkStopError && err.code === code && err.status === status && /Answer the card/.test(err.message));
  }
});

test("a guest's 403 says so, with a next step, on every Work call", async () => {
  const { client } = make(() => [403, { error: "Create a free account to do that.", code: "guest_restricted" }]);
  for (const call of [() => client.listWork("k"), () => client.getWorkItem("k", "job", "j"), () => client.reportWork("k", "j", { chatId: "c1", state: "done" }), () => client.stopWork("k", "j")]) {
    await assert.rejects(call(), (err) => err instanceof sdk.WorkGuestError && err.status === 403 && /guest account/.test(err.message));
  }
});
