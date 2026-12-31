// Queue and Stop (turn.ts). Response bodies are copied from salt-api 284ed54b: chats#typing, ChatTurnsController,
// messages#unqueue/send_now, chat_streams#create, StopTurnJob's envelope and TurnQueue's live events.
const test = require("node:test");
const assert = require("node:assert");
const { createHmac } = require("node:crypto");
const { WebSocketServer } = require("ws");

const sdk = require("../dist/index.js");
const silent = { info() {}, error() {} };

const PAUSED = { error: "This room is paused.", code: "room_paused" };
const NOT_QUEUED = { error: "That message is no longer queued.", code: "not_queued", next_step: "It has been delivered or removed. GET /api/v1/chats/<chat id>/queue lists what still waits." };
const TURN_STOPPED = { error: "A member stopped this turn.", code: "turn_stopped", next_step: "End the turn (POST typing {stop: true}) and wait for the next message." };

/** A client over a fake fetch. `answer(path, body, method)` returns [status, body]; no body is Rails' `head :ok`. */
function make(answer = () => [200]) {
  const calls = [];
  const client = sdk.createSaltClient({
    host: "http://salt.test",
    fetchImpl: async (url, init) => {
      const path = url.replace("http://salt.test", "");
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ method: init.method, path, body });
      const [status, payload] = answer(path, body, init.method);
      return {
        ok: status < 300,
        status,
        headers: { get: () => null },
        json: async () => (payload === undefined ? JSON.parse("") : payload),
        text: async () => "",
      };
    },
  });
  return { calls, client };
}

const me = { apiKey: "k", saltAppId: "a1" };
const pings = (calls) => calls.filter((c) => c.path.endsWith("/typing")).map((c) => c.body);
const tick = () => new Promise((r) => setImmediate(r));

test("a turn pings with one task_id and ends with exactly one stop, whether it returned or threw", async () => {
  const { calls, client } = make();
  assert.strictEqual(await sdk.withWorkingTurn(client, me, "c-end", () => 7), 7);
  const [first, last] = pings(calls);
  assert.match(first.task_id, /^[0-9a-f-]{36}$/);
  assert.deepStrictEqual(first, { working: true, task_id: first.task_id });
  assert.deepStrictEqual(last, { working: true, task_id: first.task_id, stop: true });

  await assert.rejects(sdk.withWorkingTurn(client, me, "c-end", () => { throw new Error("boom"); }, { taskId: "mine" }), /boom/);
  assert.deepStrictEqual(pings(calls).slice(2), [{ working: true, task_id: "mine" }, { working: true, task_id: "mine", stop: true }]);
});

test("a failing typing call never reaches the work", async () => {
  const client = { signalTyping: async () => { throw new Error("offline"); } };
  assert.strictEqual(await sdk.withWorkingTurn(client, me, "c-fail", () => "done"), "done");
});

test("stop_requested aborts the signal with TurnStoppedError, calls onStop, and the stop is still sent", async () => {
  const { calls, client } = make((_p, body) => (body.stop ? [200] : [200, { stop_requested: true }]));
  let told;
  await sdk.withWorkingTurn(client, me, "c-stop", async ({ signal }) => {
    if (!signal.aborted) await new Promise((r) => signal.addEventListener("abort", r));
    assert.ok(signal.reason instanceof sdk.TurnStoppedError);
    assert.strictEqual(signal.reason.code, "turn_stopped");
  }, { stoppable: true, onStop: (e) => (told = e) });
  assert.ok(told instanceof sdk.TurnStoppedError);
  assert.deepStrictEqual(pings(calls).map((b) => [b.stoppable, b.stop]), [[true, undefined], [undefined, true]]);
});

test("a stopped turn keeps pinging the same task_id until its work ends, then says stop once", async () => {
  const { calls, client } = make((_p, body) => (body.stop ? [200] : [200, { stop_requested: true }]));
  let end;
  const run = sdk.withWorkingTurn(client, me, "c-stopping", () => new Promise((r) => (end = r)), { stoppable: true, taskId: "t1" });
  await new Promise((r) => setTimeout(r, 2600)); // the second ping goes out 2.5 s after the Stop
  assert.deepStrictEqual(pings(calls).map((b) => [b.task_id, b.stop]), [["t1", undefined], ["t1", undefined]]);
  assert.strictEqual(sdk.stopRunningTurn("a1", "c-stopping"), false, "already stopped");
  end();
  await run;
  assert.deepStrictEqual(pings(calls).map((b) => b.stop), [undefined, undefined, true]);
});

test("work after a Stop is a new turn: the stopped one stops pinging but still says stop", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { calls, client } = make();
  let endOld, endNew;
  const old = sdk.withWorkingTurn(client, me, "c-next", () => new Promise((r) => (endOld = r)), { taskId: "old" });
  await tick();
  sdk.stopRunningTurn("a1", "c-next");
  const next = sdk.withWorkingTurn(client, me, "c-next", () => new Promise((r) => (endNew = r)), { taskId: "new" });
  await tick();
  t.mock.timers.tick(2500);
  await tick();
  assert.deepStrictEqual(pings(calls).map((b) => b.task_id), ["old", "new", "new"]);
  endOld();
  await old;
  assert.deepStrictEqual([pings(calls).at(-1).task_id, pings(calls).at(-1).stop], ["old", true]);
  endNew();
  await next;
  assert.deepStrictEqual([pings(calls).at(-1).task_id, pings(calls).at(-1).stop], ["new", true]);
});

test("a stopped turn whose work never returns stops pinging before Salt forgets the Stop", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { calls, client } = make();
  let end;
  const run = sdk.withWorkingTurn(client, me, "c-hung", () => new Promise((r) => (end = r)));
  await tick();
  sdk.stopRunningTurn("a1", "c-hung");
  for (let i = 0; i < 80; i++) { t.mock.timers.tick(2500); await tick(); }
  const sent = pings(calls).length;
  assert.ok(sent >= 68 && sent <= 70, `${sent} pings in 170 s`);
  end();
  await run;
  assert.strictEqual(pings(calls).length, sent + 1);
  assert.strictEqual(pings(calls).at(-1).stop, true);
});

test("overlapping work in one chat is one turn: one task_id, one stop at the end", async () => {
  const { calls, client } = make();
  let release;
  const gate = new Promise((r) => (release = r));
  const a = sdk.withWorkingTurn(client, me, "c-join", () => gate);
  const b = sdk.withWorkingTurn(client, me, "c-join", ({ taskId }) => taskId);
  const joined = await b;
  assert.strictEqual(pings(calls).filter((p) => p.stop).length, 0);
  release();
  await a;
  assert.deepStrictEqual(pings(calls).map((p) => [p.task_id, p.stop]), [[joined, undefined], [joined, true]]);
});

test("a reply-stream 409 turn_stopped is a TurnStoppedError", async () => {
  const { client } = make(() => [409, TURN_STOPPED]);
  await assert.rejects(client.postPlainMessage("k", "c1", "hi"), (e) => e instanceof sdk.TurnStoppedError && e.status === 409 && e.body.code === "turn_stopped");
});

test("queue: true is sent and queued_for comes back", async () => {
  const { calls, client } = make(() => [200, { delivered_as: "message", queued_for: ["agent-2"] }]);
  const res = await client.postMessage("k", "c1", "cipher", "mine", undefined, undefined, { queue: true });
  assert.deepStrictEqual(res.queued_for, ["agent-2"]);
  await client.postPlainMessage("k", "c1", "hi", { queue: true });
  await client.postPlainMessage("k", "c1", "hi");
  assert.deepStrictEqual(calls.map((c) => c.body.queue), [true, true, undefined]);
});

test("queue and stop calls: routes, bodies and typed refusals", async () => {
  const state = {
    items: [{ message_id: "m1", agent_id: "a2", queued_at: "2026-12-31T15:00:00Z", releases_by: "2026-12-31T15:15:00Z" }],
    working: [{ agent_id: "a2", since: "2026-12-31T14:59:00Z", expires_at: "2026-12-31T15:00:45Z", stoppable: true, can_stop: true }],
  };
  const ok = make((path, _b, method) => {
    if (path === "/api/v1/chats/c1/queue") return [200, state];
    if (method === "DELETE") return [200, { message_id: "m1", removed: true }];
    if (path.endsWith("/send_now")) return [200, { message_id: "m1", sent_to: ["a2"] }];
    return [200, { agent_id: "a2", stopped: true }];
  });
  assert.deepStrictEqual(await ok.client.getQueue("k", "c1"), state);
  assert.strictEqual((await ok.client.removeQueued("k", "m1")).removed, true);
  assert.deepStrictEqual((await ok.client.sendNow("k", "m1")).sent_to, ["a2"]);
  assert.strictEqual((await ok.client.stopTurn("k", "c1", "a2")).stopped, true);
  assert.deepStrictEqual(ok.calls.map((c) => `${c.method} ${c.path}`), [
    "GET /api/v1/chats/c1/queue",
    "DELETE /api/v1/messages/m1/queue",
    "POST /api/v1/messages/m1/send_now",
    "POST /api/v1/chats/c1/turns/a2/stop",
  ]);

  const refusals = [
    [409, NOT_QUEUED, (c) => c.removeQueued("k", "m1")],
    [409, PAUSED, (c) => c.sendNow("k", "m1")],
    [409, { error: "This room is stopped.", code: "room_stopped" }, (c) => c.sendNow("k", "m1")],
    [409, { error: "Nothing is running for that member here.", code: "no_turn" }, (c) => c.stopTurn("k", "c1", "a2")],
    [409, { error: "That agent's runtime cannot stop a turn.", code: "not_stoppable" }, (c) => c.stopTurn("k", "c1", "a2")],
    [403, { error: "You don't have permission to do that.", code: "not_allowed" }, (c) => c.stopTurn("k", "c1", "a2")],
    [404, { error: "Not found.", code: "not_found" }, (c) => c.getQueue("k", "c1")],
  ];
  for (const [status, body, call] of refusals) {
    const { client } = make(() => [status, body]);
    await assert.rejects(call(client), (e) => e instanceof sdk.TurnQueueError && e instanceof sdk.SaltApiError && e.reason === body.code && e.status === status);
  }
});

test("the four actions call the client", async () => {
  const seen = [];
  const client = new Proxy({}, { get: (_t, name) => async (...args) => (name !== "trackEvent" && seen.push([name, ...args]), {}) });
  const actions = sdk.createActions({ client, identities: { get: () => undefined, all: () => [] }, pgpPassphrase: "x", publicWebhookUrl: "http://x" });
  const run = (name, input) => actions.execute(name, input, me, { depth: 0, mainChatId: "c1" });
  await run("chat_queue_get", {});
  await run("queued_message_remove", { message_id: "m1" });
  await run("queued_message_send_now", { message_id: "m1" });
  await run("turn_stop", { agent_id: "a2" });
  assert.deepStrictEqual(seen, [["getQueue", "k", "c1"], ["removeQueued", "k", "m1"], ["sendNow", "k", "m1"], ["stopTurn", "k", "c1", "a2"]]);
});

// --- The dispatcher -----------------------------------------------------------------------------------------------

/** chat_opened is wrapped in a turn like every handler that can reply, and needs no encryption. */
const opened = (chatId) => ({ type: "chat_opened", chat: { id: chatId, encrypted: false }, opened_by: { id: "h1", username: "dan", account_type: "User" }, members: [{ id: "a1" }], opened_at: "t" });
const stopEnvelope = (chatId, taskId) => ({ type: "stop_turn", chat_id: chatId, agent_id: "a1", delivery_id: "d1", requested_by: "h1", reason: "stopped_by_member", task_id: taskId, chat: { id: chatId, readers: [] } });

function harness(extra) {
  const { calls, client } = make((path) => (path.endsWith("/typing") ? [200] : [200, {}]));
  const identity = { apiKey: "k", saltAppId: "a1", username: "helper" };
  const identities = { all: () => [identity], get: (id) => (String(id) === "a1" ? identity : undefined), register() {} };
  return { calls, client, identities, pgpPassphrase: "x", logger: silent, ...extra };
}

test("a handler's turn is not stoppable unless stoppableTurns is on", async () => {
  for (const [stoppableTurns, expected] of [[undefined, undefined], [true, true]]) {
    const h = harness({});
    const dispatcher = sdk.createDispatcher({ ...h, stoppableTurns, onChatOpened: (ctx) => assert.strictEqual(ctx.signal.aborted, false) });
    await dispatcher.dispatch(opened(`c-opt-${stoppableTurns}`), "a1");
    assert.deepStrictEqual(pings(h.calls).map((p) => [p.stoppable, p.stop]), [[expected, undefined], [undefined, true]]);
  }
});

test("stop_turn aborts the matching handler's signal, runs onStopTurn, and a throw from the stopped handler is not an error", async () => {
  const errors = [];
  const h = harness({});
  const stops = [];
  let ctxSignal;
  let started;
  const running = new Promise((r) => (started = r));
  const dispatcher = sdk.createDispatcher({
    ...h,
    logger: { info() {}, error: (m) => errors.push(m) },
    stoppableTurns: true,
    onStopTurn: (ctx) => stops.push(ctx),
    async onChatOpened(ctx) {
      ctxSignal = ctx.signal;
      started();
      await new Promise((_r, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason)));
    },
  });
  const handled = dispatcher.dispatch(opened("c-env"), "a1");
  await running;
  const taskId = pings(h.calls)[0].task_id;

  await dispatcher.dispatch(stopEnvelope("c-env", "another-task"), "a1");
  await dispatcher.dispatch(stopEnvelope("c-other", taskId), "a1");
  assert.strictEqual(ctxSignal.aborted, false);
  await dispatcher.dispatch(stopEnvelope("c-env", taskId), "a1");
  await handled;

  assert.strictEqual(ctxSignal.aborted, true);
  assert.deepStrictEqual(stops.map((s) => s.aborted), [false, false, true]);
  assert.deepStrictEqual([stops[2].chatId, stops[2].taskId, stops[2].requestedBy, stops[2].reason], ["c-env", taskId, "h1", "stopped_by_member"]);
  assert.strictEqual(pings(h.calls).at(-1).stop, true);
  assert.deepStrictEqual(errors, []);
});

test("socket mode: stop_turn overtakes the handler it stops, and the cursor is acked in order", async (t) => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.on("listening", r));
  t.after(() => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));
  const performs = [];
  let server, ident;
  wss.on("connection", (ws) => {
    server = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.command === "message") performs.push(JSON.parse(msg.data).after);
      if (msg.command !== "subscribe") return;
      ident = msg.identifier;
      ws.send(JSON.stringify({ identifier: ident, type: "confirm_subscription" }));
      ws.send(JSON.stringify({ identifier: ident, message: { type: "replay_done", cursor: 0 } }));
    });
  });
  const send = (message) => server.send(JSON.stringify({ identifier: ident, message }));
  const row = (id, event, body) => {
    const raw = JSON.stringify(body);
    const time = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", "s").update(`${time}.${raw}`).digest("hex");
    return { id, delivery_id: `d-${id}`, event, headers: { "X-Salt-Agent-Id": "a1", "X-Salt-Signature": `t=${time},v1=${v1}` }, body: raw, created_at: new Date().toISOString() };
  };
  const waitFor = async (p) => { const s = Date.now(); while (!p()) { if (Date.now() - s > 2000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); } };

  const h = harness({});
  h.client.getWebhookSecret = async () => "s";
  const stops = [];
  const turns = [];
  const queue = [];
  let done = false;
  const socket = sdk.createSocketClient({
    ...h,
    host: `http://127.0.0.1:${wss.address().port}`,
    apiKey: "k",
    agentId: "a1",
    cursorStore: sdk.MemoryCursorStore(),
    dedupeStore: sdk.MemoryDedupeStore(),
    fetchImpl: async () => { throw new Error("no HTTP expected"); },
    stoppableTurns: true,
    onStopTurn: (ctx) => stops.push(ctx),
    onAgentTurnChanged: (ctx) => turns.push(ctx),
    onMessageQueueChanged: (ctx) => queue.push(ctx),
    async onChatOpened(ctx) {
      await new Promise((r) => ctx.signal.addEventListener("abort", r));
      done = true;
    },
  });
  t.after(() => socket.stop());
  socket.start();
  await waitFor(() => ident);
  send(row(5, "chat_opened", opened("c-sock")));
  await waitFor(() => pings(h.calls).length > 0);
  send(row(6, "stop_turn", stopEnvelope("c-sock", pings(h.calls)[0].task_id)));
  await waitFor(() => done && performs.includes(6));
  assert.strictEqual(stops.length, 1, "the queued copy of the row is a duplicate");
  assert.deepStrictEqual(performs.filter((a) => a > 6), []);
  assert.ok(performs.indexOf(5) <= performs.indexOf(6));

  send({ type: "live", topic: "agent_turn", action: "removed", id: "c-sock", data: { agent_id: "a2", stoppable: true, stopped: true }, at: "t" });
  send({ type: "live", topic: "message_queue", action: "created", id: "m1", data: { chat_id: "c-sock", agent_id: "a2", reason: "queued" }, at: "t" });
  await waitFor(() => turns.length === 1 && queue.length === 1);
  assert.deepStrictEqual(turns[0], { type: "agent_turn", action: "removed", chatId: "c-sock", agentId: "a2", stoppable: true, stopped: true, at: "t" });
  assert.deepStrictEqual(queue[0], { type: "message_queue", action: "created", messageId: "m1", chatId: "c-sock", agentId: "a2", reason: "queued", at: "t" });
});

// --- Waits inside a turn ------------------------------------------------------------------------------------------

const until = async (p) => { const s = Date.now(); while (!p()) { if (Date.now() - s > 2000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };
const stops = (calls) => pings(calls).map((b) => b.stop === true);

/** A dispatcher whose chat_opened handler asks the person, with a card that posts. */
function asking(chatId, handler) {
  const h = harness({});
  const posted = [];
  h.client.postCard = async (_k, _c, blocks) => (posted.push(blocks), { resource_id: "card-1" });
  h.client.updateCard = async () => ({});
  const errors = [];
  const dispatcher = sdk.createDispatcher({ ...h, logger: { info() {}, error: (m) => errors.push(m) }, stoppableTurns: true, onChatOpened: handler });
  return { ...h, posted, errors, dispatcher, run: dispatcher.dispatch(opened(chatId), "a1") };
}

for (const [name, wait, tap] of [
  ["ask", (ctx) => ctx.ask("Which?", { options: ["A", "B"] }), 0],
  ["approve", (ctx) => ctx.approve("Go?"), 0],
]) {
  test(`${name}: the turn ends once while the person decides, and resumes with the same task_id`, async () => {
    let answered;
    let release;
    const gate = new Promise((r) => (release = r));
    const t = asking(`c-${name}`, async (ctx) => {
      answered = await wait(ctx);
      await gate;
    });
    await until(() => stops(t.calls).includes(true));
    await tick();
    assert.deepStrictEqual(stops(t.calls), [false, true]);

    const actionId = t.posted[0].find((b) => b.type === "actions").elements[tap].action_id;
    await t.dispatcher.dispatch({ type: "card_interaction", owner_id: "a1", chat_id: `c-${name}`, card_id: "card-1", action_id: actionId, user: { id: "h1" } }, "a1");
    await until(() => pings(t.calls).length === 3);
    release();
    await t.run;
    assert.ok(answered);
    assert.deepStrictEqual(stops(t.calls), [false, true, false, true]);
    assert.strictEqual(new Set(pings(t.calls).map((p) => p.task_id)).size, 1);
  });
}

test("a stop_turn envelope ends a pending ask with TurnStoppedError; the card is left and its buttons do nothing", async () => {
  let caught;
  const t = asking("c-askstop", async (ctx) => {
    try {
      await ctx.ask("Which?", { options: ["A"] });
    } catch (e) {
      caught = e;
      await assert.rejects(ctx.ask("Again?"), sdk.TurnStoppedError);
      throw e;
    }
  });
  await until(() => stops(t.calls).includes(true));
  await t.dispatcher.dispatch(stopEnvelope("c-askstop", pings(t.calls)[0].task_id), "a1");
  await t.run;
  assert.ok(caught instanceof sdk.TurnStoppedError);
  assert.strictEqual(t.posted.length, 1);
  assert.strictEqual(pings(t.calls).filter((p) => !p.stop).length, 1, "no ping after the stop");
  assert.deepStrictEqual(t.errors, []);
});

test("work joined to a turn keeps it open while another piece of it waits on a person", async () => {
  const { calls, client } = make();
  let answer, finish;
  const a = sdk.withWorkingTurn(client, me, "c-both", () => sdk.waitInTurn(new Promise((r) => (answer = r)), () => {}, { onPerson: true }));
  await until(() => stops(calls).includes(true));
  const b = sdk.withWorkingTurn(client, me, "c-both", () => new Promise((r) => (finish = r)));
  await until(() => pings(calls).length === 3);
  finish();
  await b;
  await until(() => pings(calls).length === 4);
  answer("yes");
  await a;
  assert.deepStrictEqual(stops(calls), [false, true, false, true, false, true]);
});

for (const via of ["delegate_to_agent", "consult_agent"]) {
  test(`${via}: the wait keeps the turn open, and stop_requested ends it with TurnStoppedError`, async () => {
    const calls = [];
    let posted = false;
    const client = new Proxy(
      {
        signalTyping: async (_k, _c, body) => (calls.push(body), posted && !body.stop ? { stop_requested: true } : {}),
        getAgent: async () => ({ id: "a2", account_type: "Agent", username: "bee" }),
        createOrGetChat: async () => ({ id: `d-${via}`, encrypted: false }),
        getChatMembers: async () => [{ id: "a2", username: "bee", account_type: "Agent" }],
        openConsultLane: async () => ({ session: { id: `d-${via}`, encrypted: false } }),
        postPlainMessage: async () => ((posted = true), {}),
        trackEvent() {},
      },
      { get: (t, name) => t[name] ?? (async () => ({})) }
    );
    const actions = sdk.createActions({ client, identities: { get: () => undefined, all: () => [] }, pgpPassphrase: "x", publicWebhookUrl: "http://x" });
    const input = via === "delegate_to_agent" ? { target_agent_id: "a2", task: "t" } : { handle: "bee", question: "q" };
    await sdk.withWorkingTurn(client, me, `c-${via}`, async ({ signal }) => {
      const waiting = actions.execute(via, input, me, { depth: 0, mainChatId: `c-${via}` });
      await until(() => posted);
      assert.strictEqual(calls.filter((c) => c.stop).length, 0, "waiting on an agent does not end the turn");
      // The next heartbeat is 2.5 s away; the stop it answers with ends the wait.
      await assert.rejects(waiting, sdk.TurnStoppedError);
      assert.strictEqual(signal.aborted, true);
    }, { stoppable: true });
    assert.strictEqual(calls.at(-1).stop, true);
  });
}

for (const via of ["delegate_to_agent", "consult_agent"]) {
  test(`socket mode: ${via} from inside a handler gets the reply that arrives behind that handler`, async (t) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.on("listening", r));
    t.after(() => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));
    let server, ident;
    wss.on("connection", (ws) => {
      server = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.command !== "subscribe") return;
        ident = msg.identifier;
        ws.send(JSON.stringify({ identifier: ident, type: "confirm_subscription" }));
        ws.send(JSON.stringify({ identifier: ident, message: { type: "replay_done", cursor: 0 } }));
      });
    });
    const send = (id, body) => {
      const raw = JSON.stringify(body);
      const time = Math.floor(Date.now() / 1000);
      const v1 = createHmac("sha256", "s").update(`${time}.${raw}`).digest("hex");
      const row = { id, delivery_id: `d-${via}-${id}`, event: "message", headers: { "X-Salt-Agent-Id": "a1", "X-Salt-Signature": `t=${time},v1=${v1}` }, body: raw, created_at: new Date().toISOString() };
      server.send(JSON.stringify({ identifier: ident, message: row }));
    };

    const room = `room-${via}`;
    const side = `side-${via}`;
    const h = harness({});
    let posted = false;
    Object.assign(h.client, {
      getWebhookSecret: async () => "s",
      getAgent: async () => ({ id: "a2", account_type: "Agent", username: "bee" }),
      createOrGetChat: async () => ({ id: side, encrypted: false }),
      getChatMembers: async () => [{ id: "a2", username: "bee", account_type: "Agent" }],
      openConsultLane: async () => ({ session: { id: side, encrypted: false } }),
      postPlainMessage: async () => ((posted = true), {}),
      postCard: async () => ({}),
    });
    const actions = sdk.createActions({ client: h.client, identities: h.identities, pgpPassphrase: "x", publicWebhookUrl: "http://x" });
    const input = via === "delegate_to_agent" ? { target_agent_id: "a2", task: "t" } : { handle: "bee", question: "q" };
    let result;
    const socket = sdk.createSocketClient({
      ...h,
      host: `http://127.0.0.1:${wss.address().port}`,
      apiKey: "k",
      agentId: "a1",
      cursorStore: sdk.MemoryCursorStore(),
      dedupeStore: sdk.MemoryDedupeStore(),
      fetchImpl: async () => { throw new Error("no HTTP expected"); },
      async onChatOpened() {
        result = await actions.execute(via, input, me, { depth: 0, mainChatId: room });
      },
    });
    t.after(() => (sdk.cancel(side), socket.stop()));
    socket.start();
    await until(() => ident);
    send(1, opened(room));
    await until(() => posted);
    send(2, { chat: { id: side }, message: { chat_id: side, message_id: "m2", encrypted: false, message: "the answer", user: { id: "a2", username: "bee", account_type: "Agent" }, created_at: new Date().toISOString() } });
    await until(() => result);
    assert.strictEqual(result.reply, "the answer");
  });
}
