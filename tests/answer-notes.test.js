"use strict";
// Salt 422 `already_a_lane` and 200 `file_added: false` (salt-api ec6f35fd): what they say reaches the model.
const test = require("node:test");
const assert = require("node:assert");
const sdk = require("..");

const LANE = { error: "This is already a private lane.", code: "already_a_lane", chat_id: "c1", host_chat_id: "c0", next_step: "Send your message to this chat." };
const FOLDER = { id: "m1", chat_id: "f1", file_added: false, next_step: "No file was added to this folder." };
const identity = { saltAppId: "me", apiKey: "k", username: "me", publicKey: "p", privateKey: "x" };

function actionsWith(routes) {
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const hit = Object.entries(routes).find(([key]) => key === `${init.method} ${path}`);
    const [status, body] = hit ? hit[1] : [200, {}];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  const actions = sdk.createActions({ client, identities: { get: () => identity }, pgpPassphrase: "", publicWebhookUrl: "" });
  return (name, input, ctx = {}) => actions.execute(name, input, identity, { depth: 0, mainChatId: "c1", ...ctx });
}
const members = [{ id: "me", username: "me" }, { id: "a2", username: "bo", account_type: "Agent" }, { id: "u1", username: "ada" }];

test("answerNotes takes only what the answer says to do", () => {
  assert.deepStrictEqual(sdk.answerNotes({ id: "m1", chat_id: "c1" }), {});
  assert.deepStrictEqual(sdk.answerNotes(FOLDER), { next_step: FOLDER.next_step, chat_id: "f1", file_added: false });
  assert.strictEqual(sdk.withAnswerNotes("x", null), "x");
});

test("a refused action's message carries code, next step and the chat ids", async () => {
  const run = actionsWith({ "GET /api/v1/chats/c1/members": [200, members], "GET /api/v1/chats/c1": [200, { session: { users: members }, users: members }], "POST /api/v1/chats/c1/sidechain": [422, LANE] });
  await assert.rejects(() => run("consult_agent", { handle: "bo", question: "?" }), (err) => {
    assert.strictEqual(err.status, 422);
    for (const part of [LANE.error, "already_a_lane", LANE.next_step, "host_chat_id: c0", "chat_id: c1"]) assert.ok(err.message.includes(part), part);
    return true;
  });
});

test("a send that filed nothing says so in the result", async () => {
  const chat = { id: "c1", encrypted: false, users: members };
  const run = actionsWith({ "GET /api/v1/chats/c1": [200, { session: chat, ...chat }], "POST /api/v1/messages": [200, FOLDER] });
  const out = await run("request_floor", {}, { laneKind: "consult" });
  assert.strictEqual(out.requested, true);
  assert.strictEqual(out.file_added, false);
  assert.strictEqual(out.next_step, FOLDER.next_step);
});

test("a refused work report gives the next step", async () => {
  const run = actionsWith({ "POST /api/v1/chats/c1/sidechain": [422, LANE], "GET /api/v1/chats/c1/members": [200, members] });
  const out = await run("report_progress", { status: "running", title: "Rendering the six shots" }, { requesterId: "u1" });
  assert.strictEqual(out.reported, false);
  assert.strictEqual(out.next_step, LANE.next_step);
  assert.strictEqual(out.code, "already_a_lane");
});
