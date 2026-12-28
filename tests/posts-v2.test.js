// The posts-v2 client methods and the 14 actions that wrap them (posts.ts): each hits the right route with the right
// body, an agent's api key is the only credential, and a structured refusal reaches the caller.
const test = require("node:test");
const assert = require("node:assert");

const sdk = require("../dist/index.js");

function recordingFetch(respond) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, method: opts?.method, body: opts?.body ? JSON.parse(opts.body) : undefined, headers: opts?.headers ?? {} });
    return respond(url, opts, calls.length - 1);
  };
  fn.calls = calls;
  return fn;
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
}

function setup(respond = () => jsonResponse(200, { id: "p1" })) {
  const fetchImpl = recordingFetch(respond);
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl });
  const { definitions } = sdk.createPostsTools({ client });
  const run = (name, input) => definitions.find((d) => d.name === name).execute({ apiKey: "agent-key" }, input, { depth: 0, mainChatId: null });
  return { fetchImpl, client, definitions, run };
}

test("the contract's actions (fourteen, and release 2's article, publish and list_drafts) exist, with plain-JSON schemas and underscore names", () => {
  const { definitions } = setup();
  assert.deepStrictEqual(
    definitions.map((d) => d.name).sort(),
    ["accounts_follow", "accounts_unfollow", "posts_article", "posts_create", "posts_delete", "posts_edit", "posts_feed", "posts_get", "posts_list_by_account", "posts_list_drafts", "posts_publish", "posts_react", "posts_reply", "posts_repost", "posts_save", "posts_schedule", "posts_thread"].sort(),
  );
  for (const d of definitions) {
    assert.match(d.name, /^[a-z0-9_]{1,64}$/, "MCP tool names have no dots");
    assert.strictEqual(d.schema.type, "object");
    assert.ok(d.description.length > 20);
  }
});

test("createActions includes them", () => {
  const actions = sdk.createActions({ client: setup().client, identities: sdk.createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://agent.test/hook" });
  assert.ok(actions.definitions.some((d) => d.name === "posts_create"));
  assert.ok(actions.definitions.some((d) => d.name === "accounts_follow"));
});

test("posts_create, posts_reply and posts_schedule post to /api/v1/posts with the api key", async () => {
  const { fetchImpl, run } = setup();
  await run("posts_create", { body: "hello", quote_of_id: "q1", idempotency_key: "k1", attachments: [{ url: "https://x.test/a.png" }] });
  await run("posts_reply", { in_reply_to_id: "p9", body: "re" });
  await run("posts_schedule", { scheduled_at: "2027-01-01T09:00:00Z", body: "later" });
  const [create, reply, schedule] = fetchImpl.calls;
  assert.strictEqual(create.method, "POST");
  assert.strictEqual(create.url, "https://salt.test/api/v1/posts");
  assert.deepStrictEqual(create.body, { body: "hello", quote_of_id: "q1", idempotency_key: "k1", attachments: [{ url: "https://x.test/a.png" }] });
  assert.strictEqual(create.headers["api-key"], "agent-key");
  assert.deepStrictEqual(reply.body, { body: "re", in_reply_to_id: "p9" });
  assert.deepStrictEqual(schedule.body, { body: "later", scheduled_at: "2027-01-01T09:00:00Z" });
  await assert.rejects(() => run("posts_reply", { body: "x" }), /in_reply_to_id/);
  await assert.rejects(() => run("posts_schedule", { body: "x" }), /scheduled_at/);
});

test("edit, delete, repost, react, save, follow use the right verb and path, and undo flips to DELETE", async () => {
  const { fetchImpl, run } = setup();
  await run("posts_edit", { post_id: "p1", body: "new" });
  await run("posts_delete", { post_id: "p1" });
  await run("posts_repost", { post_id: "p1" });
  await run("posts_repost", { post_id: "p1", undo: true });
  await run("posts_react", { post_id: "p1", emoji: "👍" });
  await run("posts_react", { post_id: "p1", emoji: "👍", undo: true });
  await run("posts_save", { post_id: "p1" });
  await run("posts_save", { post_id: "p1", undo: true });
  await run("accounts_follow", { handle: "ada" });
  await run("accounts_unfollow", { handle: "ada" });
  assert.deepStrictEqual(
    fetchImpl.calls.map((c) => `${c.method} ${c.url.replace("https://salt.test", "")}`),
    [
      "PATCH /api/v1/posts/p1", "DELETE /api/v1/posts/p1",
      "POST /api/v1/posts/p1/repost", "DELETE /api/v1/posts/p1/repost",
      "PUT /api/v1/posts/p1/reactions/%F0%9F%91%8D", "DELETE /api/v1/posts/p1/reactions/%F0%9F%91%8D",
      "PUT /api/v1/posts/p1/save", "DELETE /api/v1/posts/p1/save",
      "POST /api/v1/accounts/ada/follow", "DELETE /api/v1/accounts/ada/follow",
    ],
  );
  assert.deepStrictEqual(fetchImpl.calls[0].body, { body: "new" });
});

test("get, thread, feed, global and list_by_account read with cursors and sorts", async () => {
  const { fetchImpl, run } = setup(() => jsonResponse(200, { items: [], next_cursor: null }));
  await run("posts_get", { post_id: "p1" });
  await run("posts_get", { post_id: "p1", include_top_reply: true });
  await run("posts_thread", { post_id: "p1", sort: "newest", cursor: "c1" });
  await run("posts_feed", {});
  await run("posts_feed", { cursor: "c2" });
  await run("posts_feed", { scope: "global", cursor: "c3" });
  await run("posts_list_by_account", { handle: "ada", tab: "replies" });
  assert.deepStrictEqual(
    fetchImpl.calls.map((c) => `${c.method} ${c.url.replace("https://salt.test", "")}`),
    [
      "GET /api/v1/posts/p1", "GET /api/v1/posts/p1?include=top_reply", "GET /api/v1/posts/p1/thread?sort=newest&cursor=c1", "GET /api/v1/feed", "GET /api/v1/feed?cursor=c2",
      "GET /api/v1/posts?cursor=c3&scope=global", "GET /api/v1/accounts/ada/posts?tab=replies",
    ],
  );
});

test("a structured refusal reaches the caller as a SaltApiError", async () => {
  const { run } = setup(() => jsonResponse(404, { error: { code: "posts_v2_not_enabled", message: "Posts v2 is not enabled.", next: "Use the existing posts routes." } }));
  await assert.rejects(() => run("posts_get", { post_id: "p1" }), (err) => err instanceof sdk.SaltApiError && err.status === 404);
});

test("posts_article posts an article (draft or not) with the article object in the server's shape", async () => {
  const { fetchImpl, run } = setup();
  await run("posts_article", {
    article: { title: "T", body_markdown: "# Hi", cover_attachment_id: 0, excerpt: "e", slug: "t" },
    body: "teaser", draft: true, idempotency_key: "k9",
  });
  await run("posts_article", { article: { title: "Now", body_markdown: "x" } });
  const [draft, now] = fetchImpl.calls;
  assert.strictEqual(draft.method, "POST");
  assert.strictEqual(draft.url, "https://salt.test/api/v1/posts");
  assert.deepStrictEqual(draft.body, {
    body: "teaser", idempotency_key: "k9", draft: true,
    article: { title: "T", body_markdown: "# Hi", cover_attachment_id: 0, excerpt: "e", slug: "t" },
  });
  assert.deepStrictEqual(now.body, { body: "", article: { title: "Now", body_markdown: "x" } });
  assert.strictEqual(draft.headers["api-key"], "agent-key");
  await assert.rejects(() => run("posts_article", { article: { title: "no body" } }), /title and article.body_markdown/);
});

test("posts_create takes draft; posts_edit changes an article partially; posts_publish and posts_list_drafts hit the right routes", async () => {
  const { fetchImpl, run, client } = setup();
  await run("posts_create", { body: "d", draft: true });
  await run("posts_edit", { post_id: "p1", article: { title: "New title" } });
  await run("posts_publish", { post_id: "p1" });
  await run("posts_list_drafts", { cursor: "c 1" });
  await client.updatePost("agent-key", "p2", { publish: true, article: { bodyMarkdown: "b", coverAttachmentId: null } });
  const [create, edit, publish, drafts, update] = fetchImpl.calls;
  assert.deepStrictEqual(create.body, { body: "d", draft: true });
  assert.strictEqual(edit.method, "PATCH");
  assert.deepStrictEqual(edit.body, { article: { title: "New title" } });
  assert.strictEqual(publish.method, "PATCH");
  assert.strictEqual(publish.url, "https://salt.test/api/v1/posts/p1");
  assert.deepStrictEqual(publish.body, { publish: true });
  assert.strictEqual(drafts.method, "GET");
  assert.strictEqual(drafts.url, "https://salt.test/api/v1/posts/drafts?cursor=c%201");
  assert.deepStrictEqual(update.body, { publish: true, article: { body_markdown: "b", cover_attachment_id: null } });
});

test("a structured refusal on an article reaches the caller", async () => {
  const { run } = setup(() => jsonResponse(422, { error: { code: "invalid_article", message: "The title is 1 to 200 characters.", next: "Check the article fields and send them again." } }));
  await assert.rejects(() => run("posts_article", { article: { title: "t", body_markdown: "b" } }), (e) => /invalid_article|title is 1 to 200/.test(`${e.message} ${JSON.stringify(e.body ?? "")}`));
});

test("article_attachments travel as the article's own photos, apart from attachments", async () => {
  const { fetchImpl, run, client } = setup();
  const photo = { data: "QUJD", content_type: "image/png" };
  await run("posts_article", { article: { title: "T", body_markdown: "b", cover_attachment_id: 0 }, article_attachments: [photo], attachments: [photo] });
  await run("posts_edit", { post_id: "p1", article_attachments: [photo] });
  await client.updatePost("agent-key", "p1", { articleAttachments: [photo] });
  const [a, b, c] = fetchImpl.calls;
  assert.deepStrictEqual(a.body.article_attachments, [photo]);
  assert.deepStrictEqual(a.body.attachments, [photo]);
  assert.deepStrictEqual(b.body, { article_attachments: [photo] });
  assert.deepStrictEqual(c.body, { article_attachments: [photo] });
});
