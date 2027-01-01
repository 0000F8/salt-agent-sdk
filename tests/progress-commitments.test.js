// Item counts (`progress:`, `step=n/m`), the commitments list and progressSignal (Salt 0.295.0).
const test = require("node:test");
const assert = require("node:assert");

const sdk = require("../dist/index.js");

const row = (over) => ({ id: "wake-a-commit-1", strategy_id: "s1", what: "Check the partner rooms", state: "armed", due: "2026-12-31T08:01:47Z", ...over });
const lines = (text) => text.split("\n");
const commitmentsOf = (text) => JSON.parse(lines(text).find((l) => l.startsWith("commitments: ")).slice("commitments: ".length));

test("step and of write the progress line first and step=n/m in the header", () => {
  const text = sdk.formatWorkReport({ id: "w1", status: "running", title: "Shots", step: 2, of: 3, stepNames: ["Shot 1", "Shot 2", "Shot 3"], detail: "Rendering" });
  assert.deepStrictEqual(lines(text), [
    "[[SALT-WORK id=w1 status=running step=2/3]]",
    "Shots",
    'progress: {"step":2,"of":3,"step_names":["Shot 1","Shot 2","Shot 3"]}',
    "Rendering",
  ]);
  const back = sdk.parseWorkReport(text);
  assert.strictEqual(back.step, 2);
  assert.strictEqual(back.of, 3);
  assert.deepStrictEqual(back.stepNames, ["Shot 1", "Shot 2", "Shot 3"]);
  assert.strictEqual(back.detail, "Rendering");
});

test("step 0 is on the line and left out of the header; 12 names at most", () => {
  const text = sdk.formatWorkReport({ id: "w1", status: "running", title: "Emails", step: 0, of: 20, stepNames: Array.from({ length: 20 }, (_, i) => `E${i}`) });
  assert.strictEqual(lines(text)[0], "[[SALT-WORK id=w1 status=running]]");
  assert.strictEqual(JSON.parse(lines(text)[2].slice("progress: ".length)).step_names.length, 12);
  assert.strictEqual(sdk.parseWorkReport(text).step, 0);
});

test("a wrong count is refused, and prose that starts with progress: stays detail", () => {
  for (const bad of [{ step: 4, of: 3 }, { step: -1, of: 3 }, { step: 1.5, of: 3 }, { step: 0, of: 0 }, { step: 1, of: 2147483648 }, { step: 1 }, { of: 3 }]) {
    assert.throws(() => sdk.formatWorkReport({ id: "w", status: "running", title: "x", ...bad }), /step/i, JSON.stringify(bad));
  }
  const back = sdk.parseWorkReport("[[SALT-WORK id=w status=running]]\nx\nprogress: halfway there");
  assert.strictEqual(back.detail, "progress: halfway there");
  assert.strictEqual(back.of, undefined);
});

test("the commitments report: id, status, every field, not cut by the detail cap", () => {
  const rows = [row(), row({ id: "c2", strategy_id: null, state: "waiting", due: null, what: "w".repeat(200), needs: "Say yes to the room", started_at: "2026-12-31T08:00:47Z" })];
  const report = sdk.commitmentsReport(rows);
  assert.strictEqual(report.id, "commitments");
  assert.strictEqual(report.status, "running");
  const text = sdk.formatWorkReport(report);
  assert.strictEqual(lines(text)[0], "[[SALT-WORK id=commitments status=running kind=task]]");
  assert.ok(text.length > 500);
  assert.deepStrictEqual(commitmentsOf(text)[0], { id: "wake-a-commit-1", strategy_id: "s1", what: "Check the partner rooms", state: "armed", due: "2026-12-31T08:01:47Z", needs: null, detail: null, started_at: null, ended_at: null });
  assert.strictEqual(sdk.parseWorkReport(text).commitments.length, 2);
  assert.strictEqual(sdk.commitmentsReport([row({ state: "done", ended_at: "2026-12-31T08:00:00Z" })]).status, "done");
  assert.strictEqual(sdk.formatCommitments([]), "commitments: []");
});

test("closed rows stay 24 hours, 10 rows at most, under 4000 characters with detail dropped first", () => {
  const now = Date.parse("2026-12-31T12:00:00Z");
  const closed = (id, ended_at) => row({ id, state: "released", detail: "The room closed", ended_at, due: null });
  const kept = JSON.parse(sdk.formatCommitments([closed("old", "2026-12-30T11:00:00Z"), closed("new", "2026-12-31T11:00:00Z"), row({ id: "open" })], { now }).slice(13));
  assert.deepStrictEqual(kept.map((r) => r.id), ["open", "new"]);

  const many = Array.from({ length: 15 }, (_, i) => row({ id: `c${i}` }));
  assert.strictEqual(JSON.parse(sdk.formatCommitments(many).slice(13)).length, 10);

  const long = Array.from({ length: 10 }, (_, i) => row({ id: `c${i}`.padEnd(60, "x"), what: "w".repeat(200), needs: "n".repeat(80), detail: "d".repeat(200) }));
  const line = sdk.formatCommitments(long);
  assert.ok(line.length < 4000);
  const rows = JSON.parse(line.slice(13));
  assert.ok(rows.length < 10 && rows.length > 0);
  assert.ok(rows.every((r) => r.detail === null));

  const few = JSON.parse(sdk.formatCommitments(Array.from({ length: 9 }, (_, i) => row({ id: `c${i}`, what: "w".repeat(150), detail: "d".repeat(200) }))).slice(13));
  assert.strictEqual(few.length, 9, "details give way before rows do");
});

test("a malformed commitment is refused", () => {
  for (const bad of [{ id: "no spaces" }, { state: "soon" }, { what: "  " }, { due: "tomorrow" }, { state: "done" }]) {
    assert.throws(() => sdk.formatCommitments([row(bad)]), undefined, JSON.stringify(bad));
  }
});

test("a waiting promise gets its own row under the same id", () => {
  const report = sdk.commitmentWaitingReport(row({ state: "waiting", needs: "Say yes to the room" }));
  assert.deepStrictEqual(report, { id: "wake-a-commit-1", status: "waiting", kind: "task", title: "Check the partner rooms", detail: "needs: Say yes to the room" });
  assert.throws(() => sdk.commitmentWaitingReport(row()), /needs/);
});

function make(status, body) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: JSON.parse(opts.body) });
    return { ok: status < 300, status, headers: { get: () => undefined }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { calls, client: sdk.createSaltClient({ host: "https://salt.test", fetchImpl }) };
}

test("progressSignal posts strategy_id and kind, with the Idempotency-Key only when given", async () => {
  const answer = { mandate_id: "m1", strategy_id: "s1", kind: "step" };
  const { calls, client } = make(202, answer);
  assert.deepStrictEqual(await client.progressSignal("k", "m1", { strategyId: "s1", kind: "step" }), answer);
  assert.strictEqual(calls[0].method, "POST");
  assert.strictEqual(calls[0].url, "https://salt.test/api/v1/mandates/m1/progress_signal");
  assert.deepStrictEqual(calls[0].body, { strategy_id: "s1", kind: "step" });
  assert.strictEqual(calls[0].headers["Idempotency-Key"], undefined);
  await client.progressSignal("k", "m1", { strategyId: "s1", kind: "part" }, { idempotencyKey: "i1" });
  assert.strictEqual(calls[1].headers["Idempotency-Key"], "i1");
});

test("progressSignal refusals keep their status and code", async () => {
  for (const [status, code] of [[403, "grantee_only"], [404, undefined], [422, "not_a_plan"], [422, "invalid_kind"]]) {
    const { client } = make(status, { error: "No.", code });
    await assert.rejects(client.progressSignal("k", "m1", { strategyId: "s1", kind: "step" }), (e) => e instanceof sdk.SaltApiError && e.status === status && e.code === code);
  }
});

test("report_progress takes step, of and step_names, and tells the model about a wrong pair", async () => {
  const openpgp = require("openpgp");
  const keys = () => openpgp.generateKey({ type: "ecc", curve: "curve25519", userIDs: [{ name: "k" }], format: "armored" });
  const [agent, person] = [await keys(), await keys()];
  const posted = [];
  const client = {
    async openSidechain() { return { session: { id: "lane-1", users: [{ id: "person-1", public_key: person.publicKey }] } }; },
    async postMessage(_key, _chat, message) { posted.push(message); },
    trackEvent() {},
  };
  const actions = sdk.createActions({ client, identities: {}, pgpPassphrase: "", publicWebhookUrl: "" });
  const caller = { saltAppId: "agent-1", apiKey: "k", publicKey: agent.publicKey };
  const ctx = { depth: 0, mainChatId: "chat-1", requesterId: "person-1" };
  await assert.rejects(actions.execute("report_progress", { status: "running", title: "Shots", step: 4, of: 3 }, caller, ctx), /step no larger than of/);
  await assert.rejects(actions.execute("report_progress", { status: "running", title: "Shots", step: 1 }, caller, ctx), /together/);
  assert.strictEqual(posted.length, 0);
  await actions.execute("report_progress", { status: "running", title: "Shots", step: 1, of: 3, step_names: ["A", "B", "C"] }, caller, ctx);
  const { data } = await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: posted[0] }), decryptionKeys: await openpgp.readPrivateKey({ armoredKey: person.privateKey }) });
  const report = sdk.parseWorkReport(data);
  assert.deepStrictEqual([report.step, report.of, report.stepNames], [1, 3, ["A", "B", "C"]]);
});
