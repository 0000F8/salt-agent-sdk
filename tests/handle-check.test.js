// POST /api/v1/agents/handle_statuses. Every body below was answered by saltapp.ai (salt-api 0.300.8) on 2027-01-01.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createSaltClient, createActions, createIdentityStore, HandleCheckError, SaltApiError, checkHandlesWith } = require("../dist");

const LIVE = {
  handles: {
    zzqx4821: { taken: false, status: "available" },
    "  salt ": { taken: true, status: "taken", reason: "Username has already been taken" },
    SALT: { taken: true, status: "taken", reason: "Username has already been taken", id: "db37826a-d242-4a4e-975e-b311a03e92e3", owner_id: "44d01d55-c64a-4339-aa38-df6a99555422" },
    "": { taken: true, status: "invalid", reason: "Username can't be blank and Email is invalid" },
  },
};
const TOO_MANY = {
  error: "Ask about at most 100 handles at a time.", code: "too_many_handles", field: "handles", received: 101, limit: 100,
  next_step: 'Send {"handles": ["name", ...]} with 1 to 100 strings, splitting a longer list into several requests.',
  docs_url: "https://saltapp.ai/developers#errors-too_many_handles",
};

function client(respond) {
  const calls = [];
  const c = createSaltClient({
    host: "https://salt.test",
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, method: init.method, headers: init.headers, body });
      const [status, json] = respond(body, calls.length);
      return { ok: status < 300, status, headers: { get: () => null }, json: async () => json };
    },
  });
  return { c, calls };
}
const free = (handles) => [200, { handles: Object.fromEntries(handles.map((h) => [h, { taken: false, status: "available" }])) }];

test("one request, no api key, one typed answer per handle in the order given", async () => {
  const { c, calls } = client(() => [200, LIVE]);
  const out = await c.checkHandles(["SALT", "zzqx4821", "  salt ", ""]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://salt.test/api/v1/agents/handle_statuses");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers["api-key"], undefined);
  assert.deepEqual(out.map((r) => r.handle), ["SALT", "zzqx4821", "  salt ", ""]);
  assert.deepEqual(out[0], { handle: "SALT", ...LIVE.handles.SALT });
  assert.deepEqual(out[1], { handle: "zzqx4821", taken: false, status: "available" });
});

test("over 100 handles are asked in requests of 100 and merged in order", async () => {
  const handles = Array.from({ length: 250 }, (_, i) => `user${i}`);
  const { c, calls } = client((body) => free(body.handles));
  const out = await c.checkHandles(handles);
  assert.deepEqual(calls.map((x) => x.body.handles.length), [100, 100, 50]);
  assert.deepEqual(out.map((r) => r.handle), handles);
});

test("a handle repeated across two requests reads duplicate, as one request would say", async () => {
  const handles = ["Mara4821", ...Array.from({ length: 100 }, (_, i) => `user${i}`), " mara4821"];
  const { c } = client((body) => free(body.handles));
  const out = await c.checkHandles(handles);
  assert.equal(out[0].status, "duplicate");
  assert.equal(out[101].status, "duplicate");
  assert.equal(out[101].reason, "This handle is in the request more than once.");
  assert.equal(out[1].status, "available");
});

test("an empty list asks nothing; a non-list or non-string is refused before any request", async () => {
  const { c, calls } = client(() => [200, LIVE]);
  assert.deepEqual(await c.checkHandles([]), []);
  await assert.rejects(c.checkHandles("salt"), TypeError);
  await assert.rejects(c.checkHandles(["salt", 1]), TypeError);
  assert.equal(calls.length, 0);
});

test("a refusal is a HandleCheckError carrying the server's next_step", async () => {
  const { c } = client(() => [422, TOO_MANY]);
  await assert.rejects(c.checkHandles(["a"]), (err) => {
    assert.ok(err instanceof HandleCheckError && err instanceof SaltApiError);
    assert.equal(err.code, "too_many_handles");
    assert.equal(err.nextStep, TOO_MANY.next_step);
    assert.equal(err.limit, 100);
    assert.equal(err.received, 101);
    assert.ok(err.message.includes(TOO_MANY.next_step));
    return true;
  });
});

test("another failure stays a SaltApiError", async () => {
  const { c } = client(() => [500, { error: "boom" }]);
  await assert.rejects(c.checkHandles(["a"]), (err) => err instanceof SaltApiError && !(err instanceof HandleCheckError));
});

test("checkHandlesWith runs over any transport", async () => {
  const out = await checkHandlesWith(async () => LIVE, ["zzqx4821"]);
  assert.equal(out[0].status, "available");
});

test("the check_handles action returns the typed answers", async () => {
  const { c } = client(() => [200, LIVE]);
  const actions = createActions({ client: c, identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "" });
  const def = actions.definitions.find((d) => d.name === "check_handles");
  assert.deepEqual(def.schema.required, ["handles"]);
  const out = await actions.execute("check_handles", { handles: ["zzqx4821"] }, { saltAppId: "a", apiKey: "" }, { depth: 0, mainChatId: null });
  assert.equal(out.handles[0].status, "available");
});
