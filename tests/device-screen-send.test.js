// Which screen a task works on (`screen`, `screen_used`) and sending a file (`read_file {send: true}`).
const test = require("node:test");
const assert = require("node:assert");
const sdk = require("../dist/index.js");

const sent = { message_id: "m1", filename: "film.mp4", content_type: "video/mp4", size: 37000000, key: "a2V5", iv: "aXY=" };

test("screen: parsed, carried on the wire only when given, and a wrong word is bad_args", () => {
  assert.equal(sdk.parseTaskArgs({ goal: "g" }).screen, "own");
  for (const screen of ["none", "own", "mine"]) {
    assert.equal(sdk.parseTaskArgs({ goal: "g", screen }).screen, screen);
    assert.equal(sdk.taskCommandBody("g", { screen }).screen, screen);
  }
  assert.ok(!("screen" in sdk.taskCommandBody("g")));
  assert.throws(() => sdk.parseTaskArgs({ goal: "g", screen: "yours" }), (e) => e.code === "bad_args");
});

test("screen_used and screen_note survive the result allow-list; an old computer's result has neither", () => {
  const r = sdk.normalizeTaskResult({ status: "done", screen_used: "own", screen_note: "x".repeat(400) });
  assert.equal(r.screen_used, "own");
  assert.equal(r.screen_note.length, sdk.TASK_SCREEN_NOTE_MAX);
  const old = sdk.normalizeTaskResult({ status: "done", screen_used: "somewhere" });
  assert.ok(!("screen_used" in old) && !("screen_note" in old) && !("files" in old));
});

test("files: whole sent refs and failures get through, anything else is dropped, capped at TASK_FILES_MAX", () => {
  const r = sdk.normalizeTaskResult({ status: "done", files: [{ ...sent, extra: 1 }, { path: "/tmp/x", error: "too big" }, { message_id: "m2" }, "s"] });
  assert.deepEqual(r.files, [sent, { path: "/tmp/x", error: "too big" }]);
  assert.equal(sdk.normalizeTaskResult({ files: Array(20).fill(sent) }).files.length, 20);
  assert.ok(sdk.TASK_FILES_MAX >= 10_000);
  assert.equal(sdk.normalizeTaskResult({ files: Array(sdk.TASK_FILES_MAX + 5).fill(sent) }).files.length, sdk.TASK_FILES_MAX);
});

const CAPS = { "device.files.read": { mode: "auto", fileRoots: ["/Users/x"] } };
function host(readFile) {
  const out = [];
  const t = { async postResult(p) { out.push(sdk.decodeDeviceMessage(p)); }, async beat() {}, async reportCounts() {}, async stop() {} };
  const h = sdk.createDeviceHost({ sessionId: "s", agentId: "a", readers: { chatId: "c", publicKeys: ["k"] }, caps: CAPS }, { readFile }, t, {}, { deviceLock: new sdk.DeviceLock() });
  return { h, out };
}
const cmd = (body) => sdk.encodeDeviceMessage({ v: 1, id: "c1", seq: 1, op: "read_file", session: "s", exp: Date.now() + 30000 }, body);

test("host: send: true reaches the handler under the same file roots, and the answer carries the ref, not the bytes", async () => {
  const seen = [];
  const { h, out } = host(async (a) => { seen.push(a); return { path: a.path, size: sent.size, content_b64: "", sent }; });
  await h.handleCommand(cmd({ path: "/Users/x/film.mp4", send: true }));
  assert.equal(seen[0].send, true);
  assert.deepEqual(out[0].body.sent, sent);
  await h.stop?.("done");
});

test("host: a file too big for one message is refused with the way to send it", async () => {
  const { h, out } = host(async (a) => ({ path: a.path, size: 5e6, content_b64: "A".repeat(sdk.MAX_DEVICE_PLAINTEXT_BYTES) }));
  await h.handleCommand(cmd({ path: "/Users/x/big.bin" }));
  assert.equal(out[0].body.code, "too_large");
  assert.match(out[0].body.message, /send: true/);
});

test("a file sent in parts keeps its format and chunk size; a broken one is dropped", () => {
  const streamed = { ...sent, size: 6e9, v: "salt-stream-v1", chunk_size: 4 * 1024 * 1024 };
  assert.deepEqual(sdk.normalizeSentFile(streamed), streamed);
  assert.equal(sdk.normalizeSentFile({ ...streamed, chunk_size: 0 }), null);
  assert.equal(sdk.normalizeSentFile({ ...streamed, v: "salt-stream-v9" }), null);
});

test("host: an upload in flight reports progress and keeps the session's lease, before the result", async () => {
  const beats = [];
  const out = [];
  const t = { async postResult(p) { out.push(sdk.decodeDeviceMessage(p)); }, async beat(_s, r) { beats.push(r); }, async reportCounts() {}, async stop() {} };
  let finish;
  const readFile = async (a, ctx) => {
    ctx.progress(1e9, 4e9);
    await new Promise((r) => (finish = r));
    return { path: a.path, size: sent.size, content_b64: "", sent };
  };
  const h = sdk.createDeviceHost({ sessionId: "s", agentId: "a", readers: { chatId: "c", publicKeys: ["k"] }, caps: CAPS }, { readFile }, t, {}, { deviceLock: new sdk.DeviceLock(), beatIntervalMs: 10 });
  h.start();
  const running = h.handleCommand(cmd({ path: "/Users/x/film.mp4", send: true }));
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(beats.some((b) => b && b.last_command_at && b.last_seq === 1), "a beat says a command is running");
  finish();
  await running;
  assert.deepEqual(out.map((m) => m.header.op), ["progress", "file"]);
  assert.equal(out[0].body.step, 25);
  await h.stop("done");
});

test("the inline send limit is Salt's 50 MiB less the GCM tag", () => {
  assert.equal(sdk.DEVICE_SEND_FILE_MAX_BYTES, 50 * 1024 * 1024 - 16);
});
