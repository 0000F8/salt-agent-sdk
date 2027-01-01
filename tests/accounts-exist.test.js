const test = require("node:test");
const assert = require("node:assert");
const { accountsExistWith, accountsExistRefusal, AccountsExistError, SaltApiError } = require("../dist");

test("over 100 ids is split and the answers are joined without repeats", async () => {
  const sent = [];
  const ids = Array.from({ length: 150 }, (_, i) => `id-${i}`);
  ids.push("id-0");
  const out = await accountsExistWith(async (body) => {
    sent.push(body.ids.length);
    return { exist: body.ids.filter((id) => id !== "id-7"), gone: body.ids.filter((id) => id === "id-7") };
  }, ids);
  assert.deepStrictEqual(sent, [100, 51]);
  assert.strictEqual(out.exist.length, 149);
  assert.deepStrictEqual(out.gone, ["id-7"]);
});

test("a 422 is typed; a 404 stays an error and answers nothing", async () => {
  const bad = accountsExistRefusal(new SaltApiError("POST", "u", 422, { code: "ids_malformed", invalid: ["zz"], next_step: "Send UUIDs." }), "u");
  assert.ok(bad instanceof AccountsExistError);
  assert.deepStrictEqual(bad.invalid, ["zz"]);
  await assert.rejects(accountsExistWith(async () => { throw new SaltApiError("POST", "u", 404, {}); }, ["a"]), SaltApiError);
});
