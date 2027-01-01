// Unread parity (salt-api 0.275.0): getUnread / markChatRead / setChatArchived / setChatMuted, their createActions
// entries, and the `unread` live event on the socket client. Response bodies are copied from salt-api's controller
// (chats#unread, #mark_read, #archive, #mute) and test/controllers/api/v1/chats_unread_rule_test.rb.
const test = require("node:test");
const assert = require("node:assert");
const { WebSocketServer } = require("ws");

const sdk = require("../dist/index.js");
const silent = { info() {}, error() {} };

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

const UNREAD = { per_chat: { "chat-1": 3, "chat-2": 1 }, total: 3, muted_chat_ids: ["chat-2"] };

test("getUnread GETs /chats/unread with the api key and returns {per_chat,total,muted_chat_ids} as sent", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, UNREAD));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  assert.deepStrictEqual(await client.getUnread("k"), UNREAD);
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/chats/unread");
  assert.strictEqual(fetchImpl.calls[0].method, "GET");
  assert.strictEqual(fetchImpl.calls[0].headers["api-key"], "k");
});

test("markChatRead POSTs /chats/:id/read and returns {chat_id,last_read_message_id}", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, { chat_id: "chat-1", last_read_message_id: "m-9" }));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  assert.deepStrictEqual(await client.markChatRead("k", "chat-1"), { chat_id: "chat-1", last_read_message_id: "m-9" });
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/chats/chat-1/read");
  assert.strictEqual(fetchImpl.calls[0].method, "POST");
});

test("setChatArchived sends the explicit boolean both ways and returns archived_at", async () => {
  const fetchImpl = recordingFetch((_u, _o, i) => jsonResponse(200, { chat_id: "chat-1", archived_at: i === 0 ? "2026-12-23T10:00:00.000Z" : null }));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  assert.strictEqual((await client.setChatArchived("k", "chat-1", true)).archived_at, "2026-12-23T10:00:00.000Z");
  assert.strictEqual((await client.setChatArchived("k", "chat-1", false)).archived_at, null);
  assert.deepStrictEqual(fetchImpl.calls.map((c) => c.body), [{ archived: true }, { archived: false }]);
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/chats/chat-1/archive");
});

test("setChatMuted sends the explicit boolean and returns the resulting state", async () => {
  const fetchImpl = recordingFetch((_u, o) => jsonResponse(200, { chat_id: "chat-1", muted: JSON.parse(o.body).muted }));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  assert.deepStrictEqual(await client.setChatMuted("k", "chat-1", true), { chat_id: "chat-1", muted: true });
  assert.deepStrictEqual(await client.setChatMuted("k", "chat-1", false), { chat_id: "chat-1", muted: false });
  assert.strictEqual(fetchImpl.calls[0].url, "https://salt.test/api/v1/chats/chat-1/mute");
});

test("a non-boolean archived/muted is refused before any request (the SDK never toggles)", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(200, {}));
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  await assert.rejects(() => client.setChatArchived("k", "chat-1", undefined), TypeError);
  await assert.rejects(() => client.setChatArchived("k", "chat-1", "true"), /archived must be true or false/);
  await assert.rejects(() => client.setChatMuted("k", "chat-1", 1), /muted must be true or false/);
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test("salt-api's structured refusals surface as SaltApiError with the code (404 no seat, 422 invalid_archived)", async () => {
  const body = { error: "archived must be true or false.", code: "invalid_archived", next_step: 'Send {"archived": true} or {"archived": false}.' };
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: recordingFetch(() => jsonResponse(422, body)) });
  await assert.rejects(
    () => client.setChatArchived("k", "chat-1", true),
    (err) => err instanceof sdk.SaltApiError && err.status === 422 && err.code === "invalid_archived" && /must be true or false/.test(err.message),
  );
  const nf = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: recordingFetch(() => jsonResponse(404, { error: "Not found" })) });
  await assert.rejects(() => nf.markChatRead("k", "nope"), (err) => err.status === 404);
});

test("createActions exposes the four actions, defaults chat_id to the current chat, and marks required booleans", async () => {
  const calls = [];
  const client = {
    trackEvent() {},
    getUnread: async (k) => (calls.push(["getUnread", k]), UNREAD),
    markChatRead: async (k, c) => (calls.push(["markChatRead", k, c]), { chat_id: c }),
    setChatArchived: async (k, c, v) => (calls.push(["setChatArchived", k, c, v]), { chat_id: c, archived_at: null }),
    setChatMuted: async (k, c, v) => (calls.push(["setChatMuted", k, c, v]), { chat_id: c, muted: v }),
  };
  const actions = sdk.createActions({ client, identities: { get: () => undefined, all: () => [] }, pgpPassphrase: "x" });
  const names = actions.definitions.map((d) => d.name);
  for (const n of ["unread_get", "chat_mark_read", "chat_set_archived", "chat_set_muted"]) assert.ok(names.includes(n), n);
  assert.deepStrictEqual(actions.definitions.find((d) => d.name === "chat_set_archived").schema.required, ["archived"]);
  assert.deepStrictEqual(actions.definitions.find((d) => d.name === "chat_set_muted").schema.required, ["muted"]);

  const caller = { apiKey: "agent-key" };
  const ctx = { mainChatId: "chat-7" };
  assert.deepStrictEqual(await actions.execute("unread_get", {}, caller, ctx), UNREAD);
  await actions.execute("chat_mark_read", {}, caller, ctx);
  await actions.execute("chat_set_archived", { archived: false }, caller, ctx);
  await actions.execute("chat_set_muted", { chat_id: "chat-9", muted: true }, caller, ctx);
  assert.deepStrictEqual(calls, [
    ["getUnread", "agent-key"],
    ["markChatRead", "agent-key", "chat-7"],
    ["setChatArchived", "agent-key", "chat-7", false],
    ["setChatMuted", "agent-key", "chat-9", true],
  ]);
});

test("parseUnreadLive reads the server's live frame and rejects other topics and missing ids", () => {
  const frame = { type: "live", topic: "unread", action: "changed", id: "chat-1", data: {}, at: "2026-12-23T10:00:00.123+00:00" };
  assert.deepStrictEqual(sdk.parseUnreadLive(frame), { type: "unread", action: "changed", chatId: "chat-1", at: "2026-12-23T10:00:00.123+00:00" });
  assert.strictEqual(sdk.parseUnreadLive({ ...frame, topic: "chat_mute" }), null);
  assert.strictEqual(sdk.parseUnreadLive({ ...frame, id: null }), null);
  assert.strictEqual(sdk.parseUnreadLive({ type: "replay_done" }), null);
  assert.strictEqual(sdk.parseUnreadLive(null), null);
});

test("a socket-mode agent hears the unread live event through onUnreadChanged, with no ack, no cursor and no HTTP", async (t) => {
  const performs = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.on("listening", r));
  t.after(() => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));
  let server;
  let ident;
  wss.on("connection", (ws) => {
    server = ws;
    ws.send(JSON.stringify({ type: "welcome" }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.command === "subscribe") {
        ident = JSON.parse(msg.identifier);
        ws.send(JSON.stringify({ identifier: msg.identifier, type: "confirm_subscription" }));
        ws.send(JSON.stringify({ identifier: msg.identifier, message: { type: "replay_done", cursor: 0 } }));
      }
      if (msg.command === "message") performs.push(JSON.parse(msg.data));
    });
  });
  const puts = [];
  const fetchCalls = [];
  const heard = [];
  const socket = sdk.createSocketClient({
    host: `http://127.0.0.1:${wss.address().port}`,
    apiKey: "the-key",
    agentId: "ws-unread",
    client: { async getWebhookSecret() { return "s"; }, trackEvent() {} },
    identities: { get: () => undefined, all: () => [], register() {}, reassignId: () => undefined },
    pgpPassphrase: "x",
    logger: silent,
    cursorStore: { async get() { return 0; }, async put(_a, c) { puts.push(c); } },
    dedupeStore: sdk.MemoryDedupeStore(),
    fetchImpl: async (u) => (fetchCalls.push(u), jsonResponse(200, { updates: [], cursor: 0 })),
    onUnreadChanged: (ctx) => { heard.push(ctx); },
  });
  t.after(() => socket.stop());
  socket.start();
  const waitFor = async (p) => { const s = Date.now(); while (!p()) { if (Date.now() - s > 2000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); } };
  await waitFor(() => ident);
  await new Promise((r) => setTimeout(r, 50));
  const putsBefore = puts.length;
  const performsBefore = performs.length;
  const send = (message) => server.send(JSON.stringify({ identifier: JSON.stringify(ident), message }));
  send({ type: "live", topic: "chat_mute", action: "changed", id: "chat-1", data: { muted: true }, at: "t" });
  send({ type: "live", topic: "unread", action: "changed", id: "chat-1", data: {}, at: "2026-12-23T10:00:00.000+00:00" });
  send({ type: "live", topic: "unread", action: "changed", id: "chat-2", data: {}, at: "2026-12-23T10:00:01.000+00:00" });
  await waitFor(() => heard.length >= 2);
  assert.deepStrictEqual(heard.map((h) => h.chatId), ["chat-1", "chat-2"], "only unread frames reach the handler, in order");
  assert.strictEqual(heard[0].type, "unread");
  assert.strictEqual(performs.length, performsBefore, "a live event is never acked");
  assert.strictEqual(puts.length, putsBefore, "a live event never moves the cursor");
  assert.strictEqual(fetchCalls.length, 0, "no HTTP request: the event is the signal, nothing polls");
});

test("a throwing onUnreadChanged is logged and the next event still arrives", async (t) => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.on("listening", r));
  t.after(() => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));
  let server, ident;
  wss.on("connection", (ws) => {
    server = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.command === "subscribe") {
        ident = JSON.parse(msg.identifier);
        ws.send(JSON.stringify({ identifier: msg.identifier, type: "confirm_subscription" }));
        ws.send(JSON.stringify({ identifier: msg.identifier, message: { type: "replay_done", cursor: 0 } }));
      }
    });
  });
  const errors = [];
  let n = 0;
  const heard = [];
  const socket = sdk.createSocketClient({
    host: `http://127.0.0.1:${wss.address().port}`, apiKey: "k", agentId: "ws-unread-2",
    client: { async getWebhookSecret() { return "s"; }, trackEvent() {} },
    identities: { get: () => undefined, all: () => [], register() {}, reassignId: () => undefined },
    pgpPassphrase: "x", logger: { info() {}, error: (m) => errors.push(m) },
    cursorStore: sdk.MemoryCursorStore(), dedupeStore: sdk.MemoryDedupeStore(),
    fetchImpl: async () => jsonResponse(200, { updates: [], cursor: 0 }),
    onUnreadChanged: (ctx) => { if (n++ === 0) throw new Error("boom"); heard.push(ctx.chatId); },
  });
  t.after(() => socket.stop());
  socket.start();
  const waitFor = async (p) => { const s = Date.now(); while (!p()) { if (Date.now() - s > 2000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); } };
  await waitFor(() => ident);
  await new Promise((r) => setTimeout(r, 50));
  for (const id of ["a", "b"]) server.send(JSON.stringify({ identifier: JSON.stringify(ident), message: { type: "live", topic: "unread", action: "changed", id, data: {}, at: "t" } }));
  await waitFor(() => heard.length === 1);
  assert.deepStrictEqual(heard, ["b"]);
  assert.ok(errors.some((e) => /onUnreadChanged failed: Error/.test(e)));
});

test("onConnected fires on each confirmed subscription: first=true once, then first=false after a dropped connection reconnects", async (t) => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.on("listening", r));
  t.after(() => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));
  const sockets = [];
  wss.on("connection", (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ type: "welcome" }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.command === "subscribe") {
        ws.send(JSON.stringify({ identifier: msg.identifier, type: "confirm_subscription" }));
        ws.send(JSON.stringify({ identifier: msg.identifier, message: { type: "replay_done", cursor: 0 } }));
      }
    });
  });
  const connected = [];
  const heard = [];
  const errors = [];
  const socket = sdk.createSocketClient({
    host: `http://127.0.0.1:${wss.address().port}`, apiKey: "k", agentId: "ws-connected",
    client: { async getWebhookSecret() { return "s"; }, trackEvent() {} },
    identities: { get: () => undefined, all: () => [], register() {}, reassignId: () => undefined },
    pgpPassphrase: "x", logger: { info() {}, error: (m) => errors.push(m) },
    cursorStore: sdk.MemoryCursorStore(), dedupeStore: sdk.MemoryDedupeStore(),
    fetchImpl: async () => jsonResponse(200, { updates: [], cursor: 0 }),
    minBackoffMs: 10, maxBackoffMs: 20,
    onConnected: (ctx) => { connected.push(ctx); if (connected.length === 1) throw new Error("boom"); },
    onUnreadChanged: (ctx) => { heard.push(ctx.chatId); },
  });
  t.after(() => socket.stop());
  const waitFor = async (p) => { const s = Date.now(); while (!p()) { if (Date.now() - s > 3000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); } };
  socket.start();
  await waitFor(() => connected.length === 1);
  assert.deepStrictEqual(connected[0], { first: true, connection: 1 });

  sockets[0].terminate(); // the drop
  await waitFor(() => connected.length === 2);
  assert.deepStrictEqual(connected[1], { first: false, connection: 2 });
  assert.ok(errors.some((e) => /onConnected failed: Error/.test(e)), "a throwing handler is logged and the reconnect still happened");

  // live frames flow again on the new connection
  const ident = JSON.stringify({ channel: "AgentUpdatesChannel" });
  sockets[1].send(JSON.stringify({ identifier: ident, message: { type: "live", topic: "unread", action: "changed", id: "chat-9", data: {}, at: "t" } }));
  await waitFor(() => heard.length === 1);
  assert.deepStrictEqual(heard, ["chat-9"]);
  assert.strictEqual(connected.length, 2, "no extra calls: nothing fires on a timer");
});

test("the mute, archive and read action texts say what the server does, not more", () => {
  const actions = sdk.createActions({ client: { trackEvent() {} }, identities: { get: () => undefined, all: () => [] }, pgpPassphrase: "x" });
  const text = (n) => actions.definitions.find((d) => d.name === n).description;
  assert.match(text("chat_set_muted"), /mention of you/);
  assert.match(text("chat_set_muted"), /leave `total`/);
  assert.doesNotMatch(text("chat_set_muted"), /unread counts[^.]*unchanged/);
  assert.match(text("chat_set_archived"), /never sends a push, not even for a mention/);
  assert.match(text("chat_mark_read"), /send_read_receipts/);
});
