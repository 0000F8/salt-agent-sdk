// Nothing the SDK logs by default may hold message text. A unique marker goes in
// as the message, the sender's name, a handler's error and broken input, and
// must never come out on the console or the logger.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const util = require("node:util");
const { createHmac } = require("node:crypto");

const sdk = require("../dist/index.js");

const MARK = "PRIVATE-MARKER-7f3a9c";

function capture(t) {
  const lines = [];
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of Object.keys(original)) console[name] = (...args) => lines.push(util.format(...args));
  t.after(() => Object.assign(console, original));
  return () => {
    Object.assign(console, original);
    return lines.join("\n");
  };
}

const agent = { saltAppId: "agent-1", username: "bot", apiKey: "k", publicKey: "", privateKey: "" };
const store = { get: (id) => (id === "agent-1" ? agent : undefined), all: () => [agent], register() {}, reassignId() {} };
const client = {
  getWebhookSecret: async () => "secret",
  getChatMembers: async () => [],
  postMessage: async () => ({}),
  signalTyping: async () => {},
  trackEvent() {},
};

test("a failing message handler and an unreadable request log no text", async (t) => {
  const done = capture(t);
  let handled = 0;
  const server = sdk.createWebhookServer({
    client,
    identities: store,
    pgpPassphrase: "unused",
    async onMessage(ctx) {
      handled++;
      throw new Error(`could not answer "${ctx.text}" from ${MARK}`);
    },
  });
  const listening = server.app.listen(0);
  t.after(() => listening.close());
  const url = `http://127.0.0.1:${listening.address().port}/`;
  const post = (raw) => {
    const at = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", "secret").update(`${at}.${raw}`).digest("hex");
    return fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Salt-Agent-Id": "agent-1", "X-Salt-Signature": `t=${at},v1=${v1}` }, body: raw });
  };

  await post(JSON.stringify({ chat: { id: "c-1" }, message: { chat_id: "c-1", message_id: "m-1", message: MARK, encrypted: false, user: { id: "u-1", username: MARK, account_type: "User" } } }));
  const bad = await post(`{"message": ${MARK}`);
  await new Promise((r) => setTimeout(r, 200));

  const out = done();
  assert.equal(handled, 1);
  assert.equal(bad.status, 400);
  assert.ok(!out.includes(MARK.slice(0, 7)), out);
  assert.match(out, /onMessage failed: Error at=.*message left out/);
  assert.match(out, /unreadable request: SyntaxError/);
});

test("a broken identity store and an unreachable Salt log no text", async (t) => {
  const done = capture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-text-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "identities.json");
  fs.writeFileSync(file, `[${MARK}]`);

  sdk.createIdentityStore(file);
  await sdk.reconcileIdentityIds(store, { whoAmI: async () => { throw new Error("connect ECONNREFUSED"); } });

  const out = done();
  assert.ok(!out.includes(MARK.slice(0, 7)), out);
  assert.match(out, /failed to parse store: SyntaxError/);
  assert.match(out, /could not confirm the id of bot \(agent-1\): connect ECONNREFUSED/);
});

test("an error that holds no chat content keeps its message, Salt's sentence and next step included", async (t) => {
  const done = capture(t);
  const dispatcher = sdk.createDispatcher({
    client,
    identities: store,
    pgpPassphrase: "unused",
    async onDescribeYourself() {
      throw new sdk.SaltApiError("PATCH", `https://salt.test/api/v1/agent?q=${MARK}`, 422, { error: "That is too long.", next_step: "Send 300 characters." });
    },
    async onAccountGone() {
      throw new Error("SALT_OWNER_ID is not set");
    },
  });
  await dispatcher.dispatch({ type: "describe_yourself", agent: { id: "agent-1" }, agent_id: "agent-1" }, "agent-1");
  await dispatcher.dispatch({ type: "account_gone", agent_id: "agent-1", account_id: "u-1" }, "agent-1");

  const out = done();
  assert.ok(!out.includes(MARK), out);
  assert.match(out, /422: That is too long\. Next step: Send 300 characters\./);
  assert.match(out, /SALT_OWNER_ID is not set/);
});
