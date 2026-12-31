/**
 * Files of any size (up to the server's ceiling, by default S3's 5 TiB), end to end encrypted,
 * without holding the file in memory. The wire format is `salt-stream-v1` (salt-api
 * docs/LARGE_UPLOADS.md):
 *
 *   chunk i      = AES-256-GCM(key, nonce_i, plaintext_i) || 16-byte tag
 *   nonce_i      = prefix (7 random bytes) || i as 4 bytes big-endian || last (1 on the final chunk, else 0)
 *   ciphertext   = chunk 0 || chunk 1 || ...      (every plaintext chunk is chunk_size except the last)
 *
 * The key and prefix travel only inside the PGP-encrypted metadata, like any attachment's. A wrong
 * order, a changed byte or a cut-off file fails a tag or the length check, and nothing is written to
 * the destination.
 */
import * as nodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

export const STREAM_FORMAT = "salt-stream-v1";
export const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const TAG_BYTES = 16;
const PREFIX_BYTES = 7;
const MAX_CHUNKS = 0xffffffff;
export const MAX_STREAM_CHUNK_BYTES = 64 * 1024 * 1024;
export const MAX_STREAM_BYTES = 5 * 1024 ** 4; // 5 TiB S3 ceiling

/** A downloaded file that is not what was sent: a bad tag, a missing tail or the wrong length. */
export class FileIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileIntegrityError";
  }
}

export interface StreamParams {
  key: Buffer;
  prefix: Buffer;
  chunkSize: number;
  /** Plaintext bytes. */
  size: number;
}

export function newStreamParams(size: number, chunkSize = STREAM_CHUNK_BYTES): StreamParams {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_STREAM_CHUNK_BYTES) {
    throw new Error(`chunkSize must be a whole number from 1 to ${MAX_STREAM_CHUNK_BYTES}`);
  }
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error("size must be a non-negative safe integer");
  }
  if (streamCiphertextLength(size, chunkSize) > MAX_STREAM_BYTES) {
    throw new Error(`file is too large for salt-stream-v1 (${MAX_STREAM_BYTES} ciphertext bytes)`);
  }
  return { key: nodeCrypto.randomBytes(32), prefix: nodeCrypto.randomBytes(PREFIX_BYTES), chunkSize, size };
}

export function streamChunkCount(size: number, chunkSize: number): number {
  return Math.max(1, Math.ceil(size / chunkSize));
}

export function streamCiphertextLength(size: number, chunkSize: number): number {
  return size + TAG_BYTES * streamChunkCount(size, chunkSize);
}

function nonceFor(prefix: Buffer, index: number, last: boolean): Buffer {
  if (index > MAX_CHUNKS) throw new Error("file has too many chunks");
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce, 0);
  nonce.writeUInt32BE(index, PREFIX_BYTES);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

// [ciphertext, tag] without joining them: GCM's final() yields no bytes, and every copy of a chunk
// is garbage the process holds until the next collection.
function seal2(p: StreamParams, index: number, plaintext: Buffer): [Buffer, Buffer] {
  const last = index === streamChunkCount(p.size, p.chunkSize) - 1;
  const cipher = nodeCrypto.createCipheriv("aes-256-gcm", p.key, nonceFor(p.prefix, index, last));
  const body = cipher.update(plaintext);
  cipher.final();
  return [body, cipher.getAuthTag()];
}

export function sealStreamChunk(p: StreamParams, index: number, plaintext: Buffer): Buffer {
  return Buffer.concat(seal2(p, index, plaintext));
}

export function openStreamChunk(p: StreamParams, index: number, sealed: Buffer): Buffer {
  const last = index === streamChunkCount(p.size, p.chunkSize) - 1;
  const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", p.key, nonceFor(p.prefix, index, last));
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
  try {
    const plain = decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES));
    decipher.final(); // throws on a bad tag; the plaintext is not used before this returns
    return plain;
  } catch {
    throw new FileIntegrityError(`chunk ${index} failed authentication: the file was changed, reordered or cut off`);
  }
}

/** The metadata that goes, PGP-encrypted, into `attachment_encrypted_key`. */
export interface LargeFileMeta {
  v: typeof STREAM_FORMAT;
  key: string;
  iv: string;
  chunk_size: number;
  size: number;
  filename: string;
  content_type: string;
}

export function streamParamsFromMeta(meta: { key: string; iv: string; chunk_size?: number; size: number }): StreamParams {
  const key = Buffer.from(meta.key, "base64");
  const prefix = Buffer.from(meta.iv, "base64");
  const chunkSize = meta.chunk_size;
  if (
    key.length !== 32 ||
    prefix.length !== PREFIX_BYTES ||
    typeof chunkSize !== "number" ||
    !Number.isInteger(chunkSize) ||
    chunkSize < 1 ||
    chunkSize > MAX_STREAM_CHUNK_BYTES ||
    !Number.isSafeInteger(meta.size) ||
    meta.size < 0 ||
    streamCiphertextLength(meta.size, chunkSize) > MAX_STREAM_BYTES
  ) {
    throw new FileIntegrityError("the file's encryption details are not valid salt-stream-v1");
  }
  return { key, prefix, chunkSize, size: meta.size };
}

/** Random access to the plaintext being sent, a range at a time. */
export interface FileSource {
  size: number;
  /** Changes when the content may have changed; a resume with another fingerprint starts over. */
  fingerprint: string;
  /** `into`, when given and long enough, may be filled and returned (as a view) to save memory. */
  read(offset: number, length: number, into?: Buffer): Promise<Buffer>;
  close(): Promise<void>;
}

export async function fileSource(filePath: string): Promise<FileSource> {
  const handle = await fs.promises.open(filePath, "r");
  const stat = await handle.stat();
  return {
    size: stat.size,
    fingerprint: `file:${path.resolve(filePath)}:${stat.size}:${stat.mtimeMs}:${stat.ino}`,
    async read(offset, length, into) {
      const out = into && into.length >= length ? into.subarray(0, length) : Buffer.allocUnsafe(length);
      let got = 0;
      while (got < length) {
        const { bytesRead } = await handle.read(out, got, length - got, offset + got);
        if (bytesRead === 0) throw new Error(`${filePath} got shorter while it was being sent`);
        got += bytesRead;
      }
      return out;
    },
    close: () => handle.close(),
  };
}

/**
 * A file at an http(s) URL, read by Range. A server without ranges or a length is copied to a
 * temporary file first (removed on close), so a resume always re-reads the same bytes.
 */
export async function urlSource(url: string, doFetch: typeof fetch = fetch): Promise<FileSource> {
  const head = await doFetch(url, { method: "HEAD" });
  const size = Number(head.headers.get("content-length"));
  if (head.ok && Number.isSafeInteger(size) && size > 0 && head.headers.get("accept-ranges") === "bytes") {
    const tag = head.headers.get("etag") || head.headers.get("last-modified") || "";
    return {
      size,
      fingerprint: `url:${nodeCrypto.createHash("sha256").update(url).digest("hex")}:${size}:${tag}`,
      async read(offset, length) {
        const res = await doFetch(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
        if (res.status !== 206) throw new Error(`the source URL answered ${res.status} to a range request`);
        const body = Buffer.from(await res.arrayBuffer());
        if (body.length !== length) throw new Error("the source URL sent the wrong number of bytes");
        return body;
      },
      close: async () => {},
    };
  }

  const res = await doFetch(url);
  if (!res.ok || !res.body) throw new Error(`could not fetch the source URL (${res.status})`);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "salt-url-"));
  const temp = path.join(dir, "source");
  const out = await fs.promises.open(temp, "w", 0o600);
  try {
    for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) await out.write(piece);
  } finally {
    await out.close();
  }
  const local = await fileSource(temp);
  return {
    ...local,
    fingerprint: `url-copy:${nodeCrypto.createHash("sha256").update(url).digest("hex")}:${local.size}`,
    async close() {
      await local.close();
      await fs.promises.rm(dir, { recursive: true, force: true });
    },
  };
}

// ---- Upload ----

export interface UploadInfo {
  id: string;
  state: "uploading" | "complete";
  byte_size: number;
  part_size: number;
  part_count: number;
  uploaded_parts?: { number: number; size: number }[];
}

type ApiCall = <T>(method: string, apiPath: string, body?: unknown, opts?: { idempotencyKey?: string }) => Promise<T>;

export interface UploadOptions {
  api: ApiCall;
  doFetch: typeof fetch;
  source: FileSource;
  /**
   * Where to keep what a later call needs to resume after the process stops. It holds the file's
   * key, so it is written 0600 and deleted on success. Without it, dropped connections are still
   * retried within this call.
   */
  stateFile?: string;
  chunkSize?: number;
  /** Parts in flight at once (default 3). Memory is about this many parts (16 MiB each up to 160 GB). */
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  /** Attempts per part (default 6, with backoff). */
  attempts?: number;
  retryDelayMs?: number;
}

export interface UploadResult {
  uploadId: string;
  params: StreamParams;
  /** For the message that carries the file: reused on a retry so it is sent once. */
  sendKey: string;
  /** Removes the state file once the message is out. */
  forget(): Promise<void>;
}

interface UploadState {
  uploadId: string;
  key: string;
  prefix: string;
  chunkSize: number;
  size: number;
  fingerprint: string;
  sendKey: string;
  hashes: Map<number, string>;
}

// JSON lines: one header, then one line per chunk hash, so saving progress is an append.
async function loadState(file: string): Promise<UploadState | undefined> {
  let text: string;
  try {
    text = await fs.promises.readFile(file, "utf8");
  } catch {
    return undefined;
  }
  const lines = text.split("\n").filter(Boolean);
  try {
    const state = { ...JSON.parse(lines[0]), hashes: new Map<number, string>() } as UploadState;
    for (const line of lines.slice(1)) {
      try {
        const { c, h } = JSON.parse(line);
        state.hashes.set(c, h);
      } catch {
        // A line cut off by a crash was written before its part was sent; nothing depends on it.
      }
    }
    return state.uploadId && state.key ? state : undefined;
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function uploadEncrypted(opts: UploadOptions): Promise<UploadResult> {
  const { api, doFetch, source } = opts;
  const chunkSize = opts.chunkSize ?? STREAM_CHUNK_BYTES;

  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_STREAM_CHUNK_BYTES) {
    throw new Error(`chunkSize must be a whole number from 1 to ${MAX_STREAM_CHUNK_BYTES}`);
  }
  if (!Number.isSafeInteger(source.size) || source.size < 0) {
    throw new Error("source size is invalid");
  }
  const expectedCiphertextLength = streamCiphertextLength(source.size, chunkSize);
  if (expectedCiphertextLength > MAX_STREAM_BYTES) {
    throw new Error(`file is too large for Salt large uploads (${expectedCiphertextLength} ciphertext bytes; limit ${MAX_STREAM_BYTES})`);
  }

  let state = opts.stateFile ? await loadState(opts.stateFile) : undefined;
  let info: UploadInfo | undefined;
  if (state) {
    // A changed source must never be encrypted under the old key and nonces.
    if (state.fingerprint !== source.fingerprint || state.size !== source.size) {
      await api("DELETE", `/api/v1/uploads/${state.uploadId}`).catch(() => undefined);
      state = undefined;
    } else {
      info = await api<UploadInfo>("GET", `/api/v1/uploads/${state.uploadId}`).catch((e: { status?: number }) => {
        if (e.status === 404 || e.status === 410) return undefined;
        throw e;
      });
      if (!info) state = undefined;
    }
  }

  if (!state || !info) {
    const fresh = newStreamParams(source.size, chunkSize);
    info = await api<UploadInfo>("POST", "/api/v1/uploads", { byte_size: streamCiphertextLength(source.size, chunkSize) }, {
      idempotencyKey: nodeCrypto.randomUUID(),
    });
    state = {
      uploadId: info.id,
      key: fresh.key.toString("base64"),
      prefix: fresh.prefix.toString("base64"),
      chunkSize,
      size: source.size,
      fingerprint: source.fingerprint,
      sendKey: nodeCrypto.randomUUID(),
      hashes: new Map(),
    };
    if (opts.stateFile) {
      const { hashes: _unused, ...header } = state;
      await fs.promises.writeFile(opts.stateFile, `${JSON.stringify(header)}\n`, { mode: 0o600 });
    }
  }

  const current = state;
  const upload = info;
  const params: StreamParams = {
    key: Buffer.from(current.key, "base64"),
    prefix: Buffer.from(current.prefix, "base64"),
    chunkSize: current.chunkSize,
    size: current.size,
  };
  const total = upload.byte_size;
  if (total !== expectedCiphertextLength) throw new Error("the upload does not match this file");

  const sealedSize = params.chunkSize + TAG_BYTES;
  const lengthOf = (n: number) => (n < upload.part_count ? upload.part_size : total - upload.part_size * (upload.part_count - 1));

  // Sealing a chunk again (a part boundary inside it, or a resume) must give the same bytes: a
  // different plaintext under the same nonce would leak both.
  const seal = async (index: number, into: Buffer): Promise<[Buffer, Buffer]> => {
    const offset = index * params.chunkSize;
    const plain = await source.read(offset, Math.min(params.chunkSize, params.size - offset), into);
    const hash = nodeCrypto.createHash("sha256").update(plain).digest("base64");
    const seen = current.hashes.get(index);
    if (seen === undefined) {
      current.hashes.set(index, hash);
      if (opts.stateFile) await fs.promises.appendFile(opts.stateFile, `${JSON.stringify({ c: index, h: hash })}\n`);
    } else if (seen !== hash) {
      await api("DELETE", `/api/v1/uploads/${current.uploadId}`).catch(() => undefined);
      if (opts.stateFile) await fs.promises.rm(opts.stateFile, { force: true });
      throw new Error("the file changed while it was being sent; send it again");
    }
    return seal2(params, index, plain);
  };

  // Fills `out` with part n of the ciphertext.
  const fillPart = async (n: number, out: Buffer, scratch: Buffer): Promise<void> => {
    const start = (n - 1) * upload.part_size;
    const end = start + out.length;
    for (let i = Math.floor(start / sealedSize); i * sealedSize < end; i++) {
      let at = i * sealedSize - start;
      for (const piece of await seal(i, scratch)) {
        const from = Math.max(0, -at);
        const to = Math.min(piece.length, out.length - at);
        if (to > from) piece.copy(out, at + from, from, to);
        at += piece.length;
      }
    }
  };

  const have = new Set((upload.uploaded_parts ?? []).filter((p) => p.size === lengthOf(p.number)).map((p) => p.number));
  const todo: number[] = [];
  for (let n = 1; n <= upload.part_count; n++) if (!have.has(n)) todo.push(n);
  let sent = [...have].reduce((sum, n) => sum + lengthOf(n), 0);
  opts.onProgress?.(sent, total);

  const sendPart = async (n: number, buffer: Buffer, scratch: Buffer): Promise<void> => {
    const body = buffer.subarray(0, lengthOf(n));
    await fillPart(n, body, scratch);
    const attempts = opts.attempts ?? 6;
    for (let attempt = 1; ; attempt++) {
      opts.signal?.throwIfAborted();
      try {
        const signed = await api<{ parts: { number: number; url: string }[] }>("POST", `/api/v1/uploads/${current.uploadId}/parts`, { numbers: [n] });
        // A presigned URL carries its own authority: never send the api-key to storage.
        const res = await doFetch(signed.parts[0].url, { method: "PUT", body, signal: opts.signal });
        if (!res.ok) throw new Error(`storage refused part ${n} (${res.status})`);
        await res.arrayBuffer();
        break;
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (opts.signal?.aborted || attempt >= attempts || (status !== undefined && status >= 400 && status < 500 && status !== 429)) throw err;
        await sleep((opts.retryDelayMs ?? 500) * 2 ** (attempt - 1));
      }
    }
    sent += body.length;
    opts.onProgress?.(sent, total);
  };

  if (upload.state !== "complete") {
    let failed = false;
    const partBytes = Math.min(upload.part_size, total);
    const scratchBytes = Math.min(params.chunkSize, params.size);
    const requested = opts.concurrency ?? 3;
    // Keep default upload buffers around 256 MiB total. A maximum-size object has
    // a single part > 500 MiB, so this reduces concurrency instead of OOMing.
    const safeConcurrency = Math.max(
      1,
      Math.min(requested, Math.floor((256 * 1024 * 1024) / (partBytes + scratchBytes)) || 1)
    );
    const workers = Array.from({ length: Math.min(safeConcurrency, todo.length) }, async () => {
      // One part and one chunk buffer per worker, reused for every part.
      const buffer = Buffer.allocUnsafe(partBytes);
      const scratch = Buffer.allocUnsafe(scratchBytes);
      while (todo.length && !failed) {
        try {
          await sendPart(todo.shift() as number, buffer, scratch);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    });
    // Every worker settles before the error leaves, so nothing writes the state file afterwards.
    const results = await Promise.allSettled(workers);
    const bad = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (bad) throw bad.reason;
    await api("POST", `/api/v1/uploads/${current.uploadId}/complete`, {});
  }

  return {
    uploadId: current.uploadId,
    params,
    sendKey: current.sendKey,
    forget: async () => {
      if (opts.stateFile) await fs.promises.rm(opts.stateFile, { force: true });
    },
  };
}

// ---- Download ----

export interface DownloadOptions {
  doFetch: typeof fetch;
  /** A fresh link to the ciphertext (GET /api/v1/messages/:id/attachment_url); asked again when it expires. */
  link: () => Promise<{ url: string; byte_size: number }>;
  meta: { key: string; iv: string; chunk_size?: number; size: number };
  destPath: string;
  signal?: AbortSignal;
  onProgress?: (writtenBytes: number, totalBytes: number) => void;
  /** Consecutive failures without progress before giving up (default 6). */
  attempts?: number;
  retryDelayMs?: number;
}

/**
 * Downloads and decrypts to `destPath`, a chunk at a time. Only verified chunks are written, to
 * `<destPath>.salt-part`, which is renamed when the last chunk has checked out; a later call resumes
 * from it. A file that fails a check is deleted and the error is FileIntegrityError.
 */
export async function downloadDecrypted(opts: DownloadOptions): Promise<void> {
  const params = streamParamsFromMeta(opts.meta);
  const count = streamChunkCount(params.size, params.chunkSize);
  const sealedSize = params.chunkSize + TAG_BYTES;
  const total = streamCiphertextLength(params.size, params.chunkSize);
  // Named for this file's key, so a leftover from another file at the same path is never resumed.
  const partPath = `${opts.destPath}.${nodeCrypto.createHash("sha256").update(params.key).digest("hex").slice(0, 12)}.salt-part`;

  let handle: fs.promises.FileHandle;
  let handleClosed = false;
  try {
    handle = await fs.promises.open(partPath, "r+");
  } catch {
    handle = await fs.promises.open(partPath, "w+", 0o600);
  }
  const fail = async (err: Error): Promise<never> => {
    if (!handleClosed) {
      handleClosed = true;
      await handle.close();
    }
    await fs.promises.rm(partPath, { force: true });
    throw err;
  };

  let next = Math.min(Math.floor((await handle.stat()).size / params.chunkSize), count - 1);
  await handle.truncate(next * params.chunkSize);
  let failures = 0;

  while (next < count) {
    opts.signal?.throwIfAborted();
    const before = next;
    try {
      const link = await opts.link();
      if (link.byte_size !== total) {
        throw new FileIntegrityError(`the stored file is ${link.byte_size} bytes, expected ${total}`);
      }
      const res = await opts.doFetch(link.url, { headers: { Range: `bytes=${next * sealedSize}-` }, signal: opts.signal });
      if (res.status === 416) {
        throw new FileIntegrityError(`the stored file is not ${total} bytes`);
      }
      if (res.status === 206) {
        const range = res.headers?.get("content-range");
        const m = range ? /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range) : null;
        if (!m || Number(m[1]) !== next * sealedSize || Number(m[3]) !== total) {
          throw new FileIntegrityError(`the stored file is not ${total} bytes or storage answered the wrong range`);
        }
      } else if (res.status === 200 && next === 0) {
        const lengthHeader = res.headers?.get("content-length");
        if (lengthHeader !== undefined && Number(lengthHeader) !== total) {
          throw new FileIntegrityError(`the stored file is not ${total} bytes`);
        }
      } else {
        throw new Error(`storage answered ${res.status}`);
      }
      if (!res.body) throw new Error("storage sent no body");

      const buffer = Buffer.allocUnsafe(sealedSize);
      let filled = 0;
      for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
        let at = 0;
        while (at < piece.length) {
          if (next >= count) throw new FileIntegrityError("the stored file has extra bytes");
          const want = next === count - 1 ? total - next * sealedSize : sealedSize;
          const take = Math.min(want - filled, piece.length - at);
          buffer.set(piece.subarray(at, at + take), filled);
          filled += take;
          at += take;
          if (filled === want) {
            const plain = openStreamChunk(params, next, buffer.subarray(0, want));
            let written = 0;
            while (written < plain.length) {
              const { bytesWritten } = await handle.write(
                plain,
                written,
                plain.length - written,
                next * params.chunkSize + written
              );
              written += bytesWritten;
            }
            next++;
            filled = 0;
            opts.onProgress?.(Math.min(next * params.chunkSize, params.size), params.size);
          }
        }
      }
      if (next < count) throw new Error("the connection ended early");
    } catch (err) {
      if (err instanceof FileIntegrityError) return await fail(err);
      failures = next > before ? 1 : failures + 1;
      if (opts.signal?.aborted || failures >= (opts.attempts ?? 6)) {
        await handle.close();
        throw err;
      }
      await sleep((opts.retryDelayMs ?? 500) * 2 ** (failures - 1));
    }
  }

  await handle.truncate(params.size);
  await handle.close();
  await fs.promises.rename(partPath, opts.destPath);
}
