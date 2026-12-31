// Large files (salt-api docs/LARGE_UPLOADS.md): chunked encryption, multipart upload with retry and
// resume, ranged streaming download that fails closed. The server and object storage are a stub.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const openpgp = require("openpgp");

const sdk = require("../dist/index.js");

const CHUNK = 1024 * 1024;
const PART = 3 * 1024 * 1024 + 123; // not a multiple of the chunk, so chunks straddle parts

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "salt-large-"));

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => new ArrayBuffer(0) };
}

/** Salt's upload endpoints plus the storage behind the presigned URLs. */
function fakeServer(opts = {}) {
  const s = { uploads: new Map(), messages: [], puts: [], calls: [], failPuts: 0, cutDownloads: 0, object: undefined };
  s.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    if (u.host === "storage.test") {
      assert.ok(!init.headers?.["api-key"], "the api-key never goes to storage");
      if (method === "PUT") {
        const number = Number(u.searchParams.get("n"));
        if (opts.refusePart === number || s.failPuts > 0) {
          if (s.failPuts > 0) s.failPuts--;
          throw new TypeError("fetch failed: connection reset");
        }
        s.puts.push(number);
        s.uploads.get(u.searchParams.get("id")).parts.set(number, Buffer.from(init.body));
        return jsonResponse(200, {});
      }
      const from = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1]);
      let body = s.object.subarray(from);
      let cut = false;
      if (s.cutDownloads > 0) {
        s.cutDownloads--;
        body = body.subarray(0, Math.floor(body.length / 2));
        cut = true;
      }
      return {
        ok: true,
        status: 206,
        headers: new Headers({ "content-range": `bytes ${from}-${s.object.length - 1}/${s.object.length}` }),
        body: (async function* () {
          for (let i = 0; i < body.length; i += 70001) yield body.subarray(i, i + 70001);
          if (cut) throw new TypeError("terminated");
        })(),
      };
    }
    s.calls.push(`${method} ${u.pathname}`);
    const up = () => s.uploads.get(/uploads\/([^/]+)/.exec(u.pathname)[1]);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const payload = (x) => ({ id: x.id, state: x.state, byte_size: x.size, part_size: opts.partSize || PART, part_count: Math.ceil(x.size / (opts.partSize || PART)) });
    if (u.pathname.startsWith("/api/v1/chats/")) return jsonResponse(200, { session: { users: opts.members } });
    if (u.pathname === "/api/v1/uploads" && method === "POST") {
      const id = `up-${s.uploads.size + 1}`;
      s.uploads.set(id, { id, state: "uploading", size: body.byte_size, parts: new Map() });
      return jsonResponse(201, payload(s.uploads.get(id)));
    }
    if (u.pathname.endsWith("/parts")) {
      return jsonResponse(200, { parts: body.numbers.map((n) => ({ number: n, url: `https://storage.test/put?id=${up().id}&n=${n}` })) });
    }
    if (u.pathname.endsWith("/complete")) {
      const x = up();
      s.object = Buffer.concat([...x.parts].sort((a, b) => a[0] - b[0]).map((p) => p[1]));
      assert.strictEqual(s.object.length, x.size, "every byte arrived");
      x.state = "complete";
      return jsonResponse(200, payload(x));
    }
    if (u.pathname.startsWith("/api/v1/uploads/") && method === "DELETE") {
      s.uploads.delete(up().id);
      return jsonResponse(200, {});
    }
    if (u.pathname.startsWith("/api/v1/uploads/")) {
      const x = up();
      if (!x) return jsonResponse(404, { error: "Not found" });
      return jsonResponse(200, { ...payload(x), uploaded_parts: [...x.parts].map(([number, b]) => ({ number, size: b.length })) });
    }
    if (u.pathname === "/api/v1/messages") {
      s.messages.push({ body, headers: init.headers });
      return jsonResponse(200, { message_id: "m-1" });
    }
    if (u.pathname.endsWith("/attachment_url")) return jsonResponse(200, { url: "https://storage.test/get", byte_size: s.object.length, expires_in: 3600 });
    return jsonResponse(404, {});
  };
  return s;
}

async function keypair() {
  return openpgp.generateKey({ type: "ecc", curve: "curve25519", userIDs: [{ name: "x" }], passphrase: "pw", format: "armored" });
}

function writeFile(dir, size) {
  const file = path.join(dir, "video.mp4");
  fs.writeFileSync(file, crypto.randomBytes(size));
  return file;
}

const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

async function uploaded(size = 8 * CHUNK + 5) {
  const dir = tmp();
  const file = writeFile(dir, size);
  const server = fakeServer();
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: server.fetch });
  const source = await sdk.fileSource(file);
  const result = await client.uploadFile("k", source, { chunkSize: CHUNK });
  await source.close();
  const meta = { v: sdk.STREAM_FORMAT, key: result.params.key.toString("base64"), iv: result.params.prefix.toString("base64"), chunk_size: CHUNK, size, filename: "video.mp4" };
  return { dir, file, server, client, meta };
}

test("the stream format: nonces carry the chunk number and the final flag", () => {
  const p = sdk.newStreamParams(2 * CHUNK, CHUNK);
  const chunk = crypto.randomBytes(CHUNK);
  const sealed = sdk.sealStreamChunk(p, 1, chunk);
  const nonce = Buffer.concat([p.prefix, Buffer.from([0, 0, 0, 1, 1])]);
  const d = crypto.createDecipheriv("aes-256-gcm", p.key, nonce);
  d.setAuthTag(sealed.subarray(-16));
  assert.deepStrictEqual(Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]), chunk);
  assert.strictEqual(sdk.streamCiphertextLength(0, CHUNK), 16);
  assert.strictEqual(sdk.streamCiphertextLength(CHUNK + 1, CHUNK), CHUNK + 1 + 32);
});

test("sendFile streams a big file in parts, posts a reference, and only members can read the key", async () => {
  const human = await keypair();
  const dir = tmp();
  const size = sdk.MAX_ATTACHMENT_BYTES + 3 * 1024 * 1024 + 7;
  const file = writeFile(dir, size);
  const server = fakeServer({ members: [{ id: "h", public_key: human.publicKey }] });
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: server.fetch });
  server.failPuts = 2; // two dropped connections, retried
  const progress = [];

  await client.sendFile("k", "chat-1", { path: file, contentType: "video/mp4", stateFile: path.join(dir, "state"), onProgress: (a, b) => progress.push([a, b]) });

  const post = server.messages[0].body;
  assert.strictEqual(post.attachment, undefined);
  assert.strictEqual(post.attachment_upload_id, "up-1");
  const meta = await sdk.decryptAttachmentMeta(post.attachment_encrypted_key, human.privateKey, "pw");
  assert.deepStrictEqual([meta.v, meta.size, meta.filename, meta.content_type], [sdk.STREAM_FORMAT, size, "video.mp4", "video/mp4"]);
  assert.strictEqual(server.object.length, sdk.streamCiphertextLength(size, meta.chunk_size));
  assert.ok(!fs.existsSync(path.join(dir, "state")), "the state file (it holds the key) is removed");
  assert.deepStrictEqual(progress.at(-1), [server.object.length, server.object.length]);

  const out = path.join(dir, "out");
  server.cutDownloads = 3; // the download drops three times and resumes from the last good chunk
  await client.downloadFile("k", "m-1", meta, out, { retryDelayMs: 1 });
  assert.strictEqual(sha(out), sha(file));
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ["out", "video.mp4"]);
});

test("sendAttachment above the inline limit takes the streamed path by itself", async () => {
  const human = await keypair();
  const server = fakeServer({ members: [{ id: "h", public_key: human.publicKey }] });
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: server.fetch });
  const bytes = crypto.randomBytes(sdk.MAX_ATTACHMENT_BYTES + 1);

  await client.sendAttachment("k", "chat-1", { bytes, filename: "big.bin", contentType: "application/octet-stream" });

  const post = server.messages[0].body;
  assert.strictEqual(post.attachment, undefined);
  assert.strictEqual(post.attachment_upload_id, "up-1");
  const meta = await sdk.decryptAttachmentMeta(post.attachment_encrypted_key, human.privateKey, "pw");
  assert.deepStrictEqual([meta.v, meta.size, meta.filename], [sdk.STREAM_FORMAT, bytes.length, "big.bin"]);
  assert.strictEqual(server.object.length, sdk.streamCiphertextLength(bytes.length, meta.chunk_size));
});

test("a stopped process resumes from its state file and sends only the missing parts", async () => {
  const dir = tmp();
  const file = writeFile(dir, 10 * CHUNK);
  const stateFile = path.join(dir, "state");
  const server = fakeServer({ refusePart: 3 });
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: server.fetch });
  const run = async (c) => {
    const source = await sdk.fileSource(file);
    try {
      return await c.uploadFile("k", source, { chunkSize: CHUNK, stateFile, concurrency: 1, attempts: 2, retryDelayMs: 1 });
    } finally {
      await source.close();
    }
  };
  await assert.rejects(run(client), /connection reset/);
  assert.strictEqual(fs.statSync(stateFile).mode & 0o777, 0o600);
  const before = [...server.puts];
  assert.deepStrictEqual(before, [1, 2]);

  const healed = sdk.createSaltClient({
    host: "https://salt.test",
    fetchImpl: (url, init) => (url.includes("&n=3") ? Promise.resolve((server.puts.push(3), server.uploads.get("up-1").parts.set(3, Buffer.from(init.body)), jsonResponse(200, {}))) : server.fetch(url, init)),
  });
  await run(healed);
  assert.deepStrictEqual(server.puts, [1, 2, 3, 4], "parts 1 and 2 are not sent again");
  assert.strictEqual(server.uploads.size, 1);
});

test("a file that changed is not resumed: it starts over under a new key", async () => {
  const dir = tmp();
  const file = writeFile(dir, 10 * CHUNK);
  const stateFile = path.join(dir, "state");
  const server = fakeServer({ refusePart: 2 });
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: server.fetch });
  const source = await sdk.fileSource(file);
  await assert.rejects(client.uploadFile("k", source, { chunkSize: CHUNK, stateFile, concurrency: 1, attempts: 1 }));
  await source.close();
  const oldKey = JSON.parse(fs.readFileSync(stateFile, "utf8").split("\n")[0]).key;

  fs.writeFileSync(file, crypto.randomBytes(10 * CHUNK));
  const again = await sdk.fileSource(file);
  await assert.rejects(client.uploadFile("k", again, { chunkSize: CHUNK, stateFile, concurrency: 1, attempts: 1 }));
  await again.close();
  assert.notStrictEqual(JSON.parse(fs.readFileSync(stateFile, "utf8").split("\n")[0]).key, oldKey);
  assert.ok(server.calls.includes("DELETE /api/v1/uploads/up-1"));
});

for (const [name, damage] of [
  ["a flipped byte", (b) => ((b[3 * CHUNK] ^= 1), b)],
  ["a cut-off file", (b) => b.subarray(0, b.length - 100)],
  ["a file cut at a chunk boundary", (b) => b.subarray(0, 7 * (CHUNK + 16))],
  ["extra bytes", (b) => Buffer.concat([b, Buffer.alloc(10)])],
  ["swapped chunks", (b) => Buffer.concat([b.subarray(CHUNK + 16, 2 * (CHUNK + 16)), b.subarray(0, CHUNK + 16), b.subarray(2 * (CHUNK + 16))])],
]) {
  test(`download fails closed on ${name}`, async () => {
    const { dir, server, client, meta } = await uploaded();
    server.object = damage(Buffer.from(server.object));
    const out = path.join(dir, "out");
    await assert.rejects(client.downloadFile("k", "m-1", meta, out, { retryDelayMs: 1 }), sdk.FileIntegrityError);
    assert.deepStrictEqual(fs.readdirSync(dir), ["video.mp4"], "no output and no part file are left");
  });
}

test("the last chunk cannot be passed off as a non-final one (a shorter declared size)", async () => {
  const { dir, server, client, meta } = await uploaded(2 * CHUNK);
  server.object = server.object.subarray(0, CHUNK + 16);
  await assert.rejects(client.downloadFile("k", "m-1", { ...meta, size: CHUNK }, path.join(dir, "out")), sdk.FileIntegrityError);
});

test("urlSource reads a URL by range", async () => {
  const data = crypto.randomBytes(5000);
  const fetchImpl = async (url, init = {}) => {
    if (init.method === "HEAD") return { ok: true, headers: new Headers({ "content-length": "5000", "accept-ranges": "bytes", etag: "e" }) };
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range);
    return { status: 206, arrayBuffer: async () => Uint8Array.from(data.subarray(+a, +b + 1)).buffer };
  };
  const source = await sdk.urlSource("https://files.test/a.bin", fetchImpl);
  assert.deepStrictEqual(await source.read(100, 200), data.subarray(100, 300));
  assert.strictEqual(source.size, 5000);
});

const large = require("../dist/largeFile.js");

test("a size mismatch from the link removes the part file", async () => {
  const { dir, server, client, meta } = await uploaded();
  const out = path.join(dir, "out");
  const part = `${out}.${crypto.createHash("sha256").update(Buffer.from(meta.key, "base64")).digest("hex").slice(0, 12)}.salt-part`;
  fs.writeFileSync(part, Buffer.alloc(CHUNK));
  server.object = server.object.subarray(1);
  await assert.rejects(client.downloadFile("k", "m-1", meta, out, { retryDelayMs: 1 }), /expected/);
  assert.deepStrictEqual(fs.readdirSync(dir), ["video.mp4"]);
});

for (const [name, answer] of [
  ["a 206 that starts at another offset", (n) => ({ status: 206, headers: new Headers({ "content-range": `bytes 1-${n - 1}/${n}` }) })],
  ["a 206 without a Content-Range", () => ({ status: 206, headers: new Headers() })],
  ["a 200 of another length", (n) => ({ status: 200, headers: new Headers({ "content-length": String(n - 1) }) })],
  ["a 416", () => ({ status: 416, headers: new Headers() })],
]) {
  test(`download refuses ${name}`, async () => {
    const { dir, server, meta } = await uploaded();
    const client = sdk.createSaltClient({
      host: "https://salt.test",
      fetchImpl: async (url, init) =>
        url.startsWith("https://storage.test/get") ? { ...answer(server.object.length), body: (async function* () { yield server.object; })() } : server.fetch(url, init),
    });
    await assert.rejects(client.downloadFile("k", "m-1", meta, path.join(dir, "out"), { retryDelayMs: 1 }), sdk.FileIntegrityError);
    assert.deepStrictEqual(fs.readdirSync(dir), ["video.mp4"]);
  });
}

test("DecryptedAttachment.data is optional in the published types", () => {
  assert.match(fs.readFileSync(path.join(__dirname, "../dist/webhook.d.ts"), "utf8"), /\bdata\?: Buffer/);
});

test("stream parameters and object size are bounded on upload and download", async () => {
  for (const [size, chunk] of [[1, 0], [1, 1.5], [1, large.MAX_STREAM_CHUNK_BYTES + 1], [-1, CHUNK], [1.5, CHUNK], [large.MAX_STREAM_BYTES, CHUNK]]) {
    assert.throws(() => sdk.newStreamParams(size, chunk), /chunkSize|size|too large/);
  }
  const meta = { key: Buffer.alloc(32).toString("base64"), iv: Buffer.alloc(7).toString("base64"), chunk_size: CHUNK, size: large.MAX_STREAM_BYTES };
  assert.throws(() => large.streamParamsFromMeta(meta), sdk.FileIntegrityError);
  const api = async () => assert.fail("nothing is asked of the server");
  const run = (size, chunkSize) => large.uploadEncrypted({ api, doFetch: api, chunkSize, source: { size, fingerprint: "f", read: api, close: api } });
  await assert.rejects(run(1, 0), /chunkSize/);
  await assert.rejects(run(-1), /source size is invalid/);
  await assert.rejects(run(large.MAX_STREAM_BYTES), /too large/);
});

test("upload buffers are bounded: large parts lower the number of workers", async () => {
  const server = fakeServer({ partSize: 100 * CHUNK });
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: server.fetch });
  let reads = 0;
  const source = { size: 1024 * CHUNK, fingerprint: "f", read: async () => { reads++; throw new Error("stop here"); }, close: async () => {} };
  await assert.rejects(client.uploadFile("k", source, { chunkSize: CHUNK, concurrency: 8 }), /stop here/);
  assert.strictEqual(reads, 2, "two workers fit in 256 MiB");
});

test("no part buffer is allocated when there is nothing left to send", async () => {
  const dir = tmp();
  const file = writeFile(dir, 4 * CHUNK);
  const stateFile = path.join(dir, "state");
  const server = fakeServer();
  let failComplete = true;
  const client = sdk.createSaltClient({
    host: "https://salt.test",
    fetchImpl: (url, init) => (failComplete && url.endsWith("/complete") ? Promise.resolve(jsonResponse(422, { error: "no" })) : server.fetch(url, init)),
  });
  const source = await sdk.fileSource(file);
  await assert.rejects(client.uploadFile("k", source, { chunkSize: CHUNK, stateFile }));
  failComplete = false;
  const real = Buffer.allocUnsafe;
  const sizes = [];
  Buffer.allocUnsafe = (n) => (sizes.push(n), real(n));
  try {
    await client.uploadFile("k", source, { chunkSize: CHUNK, stateFile });
  } finally {
    Buffer.allocUnsafe = real;
    await source.close();
  }
  // the stub's own Buffer.concat allocates the whole object; a worker would take PART and CHUNK
  assert.deepStrictEqual(sizes.filter((n) => n === PART || n === CHUNK), []);
});

test("inline download refuses metadata over the inline cap before fetching", async () => {
  const client = sdk.createSaltClient({ host: "https://salt.test", fetchImpl: async () => assert.fail("no request") });
  const meta = { key: "k", iv: "i", size: sdk.MAX_ATTACHMENT_BYTES + 1, filename: "x" };
  await assert.rejects(client.downloadFile("k", "m-1", meta, path.join(tmp(), "out")), /too large/);
});

test("decryptAttachmentMeta refuses malformed metadata", async () => {
  const human = await keypair();
  const seal = async (text) => openpgp.encrypt({ message: await openpgp.createMessage({ text }), encryptionKeys: await openpgp.readKey({ armoredKey: human.publicKey }) });
  for (const bad of ["null", "3", "{}", JSON.stringify({ key: 1, iv: "a", size: 1 }), JSON.stringify({ key: "a", iv: "a", size: "1" })]) {
    await assert.rejects(sdk.decryptAttachmentMeta(await seal(bad), human.privateKey, "pw"), /malformed/);
  }
});
