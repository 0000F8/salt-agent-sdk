// PGP message crypto, wallet-payload crypto, and attachment decryption.
// Ported from salt-claude-agent/src/{pgp,walletCrypto,attachments}.js --
// zero LLM/agent-loop dependency in the original, moved verbatim with types.

import * as openpgp from "openpgp";
import * as nodeCrypto from "node:crypto";

export interface GeneratedKeypair {
  publicKey: string;
  privateKey: string;
  revocationCertificate: string;
  fingerprint: string;
}

/**
 * Decrypt an armored PGP message with the agent's private key, or with a
 * keyring of several (the active key plus retired ones after a chat-key
 * reset). Salt encrypts each message to every chat member's public key, so the
 * agent's own key is among the recipients and can read the ciphertext
 * directly. openpgp matches the message's recipient key ids itself. A key in
 * the ring that cannot be read or unlocked is skipped; if none opens the
 * message this throws.
 *
 * Single key: `decrypt(msg, armoredKey, passphrase)` (unchanged). Keyring:
 * `decrypt(msg, [armoredActive, armoredRetired...], passphrase)`, or entries
 * of `{ armoredKey, passphrase }` when keys have different passphrases.
 */
export type DecryptionKeyInput = string | { armoredKey: string; passphrase?: string };

export async function decrypt(
  armoredMessage: string,
  armoredPrivateKey: DecryptionKeyInput | DecryptionKeyInput[],
  passphrase: string = ""
): Promise<string> {
  if (!Array.isArray(armoredPrivateKey)) {
    const single = typeof armoredPrivateKey === "string" ? armoredPrivateKey : armoredPrivateKey.armoredKey;
    const pass = typeof armoredPrivateKey === "string" ? passphrase : armoredPrivateKey.passphrase ?? passphrase;
    const privateKey = await openpgp.decryptKey({
      privateKey: await openpgp.readPrivateKey({ armoredKey: single }),
      passphrase: pass,
    });
    const { data } = await openpgp.decrypt({
      message: await openpgp.readMessage({ armoredMessage }),
      decryptionKeys: [privateKey],
    });
    return data as string;
  }
  const keys: openpgp.PrivateKey[] = [];
  for (const entry of armoredPrivateKey) {
    const armoredKey = typeof entry === "string" ? entry : entry.armoredKey;
    const pass = typeof entry === "string" ? passphrase : entry.passphrase ?? passphrase;
    try {
      const key = await openpgp.readPrivateKey({ armoredKey });
      keys.push(key.isDecrypted() ? key : await openpgp.decryptKey({ privateKey: key, passphrase: pass }));
    } catch {
      // an unreadable or unopenable generation is skipped, never fatal
    }
  }
  if (keys.length === 0) throw new Error("No usable decryption key");
  const { data } = await openpgp.decrypt({
    message: await openpgp.readMessage({ armoredMessage }),
    decryptionKeys: keys,
  });
  return data as string;
}

/**
 * Encrypt plaintext to one or more armored public keys. Passing every
 * non-agent member's key produces a single ciphertext all of them can read
 * -- what Salt stores in a message's `message` field.
 */
export async function encryptFor(plaintext: string, armoredPublicKeys: string[]): Promise<string> {
  const keys = await Promise.all(armoredPublicKeys.map((k) => openpgp.readKey({ armoredKey: k })));
  const result = await openpgp.encrypt({
    message: await openpgp.createMessage({ text: plaintext }),
    encryptionKeys: keys,
  });
  return result as string;
}

/**
 * Generate a fresh agent keypair -- same curve/format the Salt frontend
 * uses (salt-fe's src/utilities/encrypt.jsx generateKeys()), so a key
 * minted here is indistinguishable from one a human created through the UI.
 */
export async function generateKeypair(passphrase: string): Promise<GeneratedKeypair> {
  const { privateKey, publicKey, revocationCertificate } = await openpgp.generateKey({
    type: "ecc",
    curve: "curve25519",
    userIDs: [{}],
    passphrase,
    format: "armored",
  });
  const fingerprint = await (await openpgp.readKey({ armoredKey: publicKey })).getFingerprint();
  return { publicKey, privateKey, revocationCertificate, fingerprint };
}

/**
 * Detached-signs `text` (armored) with the agent's own private key --
 * identityShare.ts's share() uses this over the RFC 8785 canonical JSON of
 * a slice's sections array, matching how salt-api's AgentCardSigner signs
 * a card (see identity.ts's canonicalizeJcs), except with this agent's own
 * OpenPGP key rather than Salt's Ed25519 Web Bot Auth key -- a slice is
 * signed as coming from the agent, never checked/signed by Salt itself.
 */
export async function signDetached(text: string, armoredPrivateKey: string, passphrase: string): Promise<string> {
  const privateKey = await openpgp.decryptKey({
    privateKey: await openpgp.readPrivateKey({ armoredKey: armoredPrivateKey }),
    passphrase,
  });
  const signature = await openpgp.sign({
    message: await openpgp.createMessage({ text }),
    signingKeys: privateKey,
    detached: true,
    format: "armored",
  });
  return signature as string;
}

/**
 * Verifies an armored detached signature over `text` against a single
 * armored public key. Never throws -- returns false for anything that
 * doesn't check out (a tampered payload, a signature from a different key,
 * an unparseable signature), the same "never a silent false positive, but
 * always a plain boolean to the caller" shape identityShare.ts needs when
 * deciding whether an incoming slice is `verified`.
 */
export async function verifyDetached(text: string, armoredSignature: string, armoredPublicKey: string): Promise<boolean> {
  try {
    const publicKey = await openpgp.readKey({ armoredKey: armoredPublicKey });
    const signature = await openpgp.readSignature({ armoredSignature });
    const message = await openpgp.createMessage({ text });
    const result = await openpgp.verify({ message, signature, verificationKeys: publicKey });
    // An empty array (no signature packet matches any given verification
    // key) must read as unverified, not as a vacuously-true "nothing to
    // await" -- openpgp.js only rejects `verified` for a KNOWN signature
    // that fails the check, not for the absence of one at all.
    if (result.signatures.length === 0) return false;
    await result.signatures[0].verified; // throws (caught above) on an invalid signature
    return true;
  } catch {
    return false;
  }
}

export interface WalletSecrets {
  private_key: string;
  mnemonic?: string | null;
}

/**
 * Encrypt a wallet's secrets for upload via client.createWallet. Byte
 * compatible with salt-fe's walletVault.js wire format: base64 of a
 * 12-byte random IV || AES-256-GCM ciphertext || 16-byte auth tag. AAD
 * binds the ciphertext to the wallet's public_address (same as the browser
 * vault), so a payload can't be replayed onto a different wallet row.
 * There is no human-memorable recovery phrase here -- the master key
 * (WALLET_MASTER_KEY) is the only key, held by this process alone.
 */
export function encryptWalletPayload(masterKeyHex: string, secrets: WalletSecrets, publicAddress: string): string {
  const key = Buffer.from(masterKeyHex, "hex");
  const iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(publicAddress, "utf8"));
  const plaintext = Buffer.from(JSON.stringify({ private_key: secrets.private_key, mnemonic: secrets.mnemonic || null }), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString("base64");
}

/**
 * The exact inverse of encryptWalletPayload. Throws when the key, the address
 * (bound as AAD) or the payload is not the one it was made with.
 */
export function decryptWalletPayload(masterKeyHex: string, encryptedPayload: string, publicAddress: string): WalletSecrets {
  const raw = Buffer.from(encryptedPayload, "base64");
  if (raw.length <= 28) throw new Error("Not an encrypted wallet payload.");
  const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", Buffer.from(masterKeyHex, "hex"), raw.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(publicAddress, "utf8"));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const plaintext = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8")) as WalletSecrets;
}

/**
 * Decrypt a message attachment's ciphertext bytes (see client.getAttachment).
 * Mirrors salt-fe's src/utilities/attachments.js: Web Crypto AES-256-GCM
 * output is ciphertext with the 16-byte auth tag appended, so Node's crypto
 * module needs that tag split off and set explicitly via setAuthTag.
 */
export function decryptAttachment(ciphertextBuffer: Buffer, keyB64: string, ivB64: string): Buffer {
  const key = Buffer.from(keyB64, "base64");
  const iv = Buffer.from(ivB64, "base64");
  const tag = ciphertextBuffer.subarray(ciphertextBuffer.length - 16);
  const encrypted = ciphertextBuffer.subarray(0, ciphertextBuffer.length - 16);

  const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

/**
 * Mirrors salt-api's Api::V1::MessagesController::MAX_ATTACHMENT_BYTES --
 * the largest file sent inline (held in memory on both sides). Bigger files go
 * in parts and are streamed (largeFile.ts, client.sendFile / downloadFile). Checked again
 * here on BOTH ends: client.sendAttachment refuses to even try encrypting
 * more than this (no point burning a PGP round-trip on an upload the
 * server will 413), and webhook.ts's inbound decrypt refuses to download
 * and decrypt a declared size above this cap before ever calling
 * getAttachment, so a message whose PGP-encrypted metadata lies about its
 * own size can't make an agent pull down and hold an unbounded blob.
 */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** Decrypts `resource.encrypted_key` of an attachment into the metadata client.downloadFile takes
 *  ({key, iv, filename, content_type, size, and for a streamed file v and chunk_size}). */
export async function decryptAttachmentMeta(
  encryptedKey: string,
  armoredPrivateKey: DecryptionKeyInput | DecryptionKeyInput[],
  passphrase: string = ""
): Promise<{ v?: string; key: string; iv: string; chunk_size?: number; size: number; filename: string; content_type?: string }> {
  const parsed = JSON.parse(await decrypt(encryptedKey, armoredPrivateKey, passphrase));
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    typeof parsed.key !== "string" ||
    typeof parsed.iv !== "string" ||
    !Number.isSafeInteger(parsed.size)
  ) {
    throw new Error("attachment metadata is malformed");
  }
  return parsed as {
    v?: string;
    key: string;
    iv: string;
    chunk_size?: number;
    size: number;
    filename: string;
    content_type?: string;
  };
}

export interface EncryptedAttachmentBytes {
  /** Ciphertext with the 16-byte GCM auth tag appended -- byte-identical
   *  shape to what salt-fe's encryptFileBytes (Web Crypto subtle.encrypt)
   *  produces, and what decryptAttachment above (and the web's
   *  decryptFileBytes) expect to split apart again. */
  ciphertext: Buffer;
  keyB64: string;
  ivB64: string;
}

/**
 * Encrypt a file's plaintext bytes for a chat attachment: a fresh one-time
 * AES-256-GCM key per file (no key reuse across attachments, matching
 * salt-fe's src/utilities/attachments.js encryptFileBytes), producing the
 * exact wire format salt-api's Attachment stores and decryptAttachment
 * above (and the web's own decryptFileBytes) already parse. The key/iv are
 * never sent to Salt directly -- callers PGP-encrypt them (alongside the
 * real filename/content_type) into the message's `attachment_encrypted_key`
 * field via encryptFor, exactly as client.sendAttachment does.
 */
export function encryptAttachment(plaintext: Buffer): EncryptedAttachmentBytes {
  const key = nodeCrypto.randomBytes(32);
  const iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: Buffer.concat([encrypted, tag]),
    keyB64: key.toString("base64"),
    ivB64: iv.toString("base64"),
  };
}

/**
 * Content types client.sendAttachment (and any agent-driven "send a file"
 * tool built on it) will actually send. Deliberately narrow: an agent's
 * `content_type` argument is caller-supplied, and salt-api/salt-fe both
 * trust whatever content_type rides inside the PGP-encrypted metadata blob
 * (it's never sniffed from bytes), so refusing anything outside a known-good
 * list here is the one place that catches a mistaken or malicious value
 * before it reaches another member's browser as a rendering decision (e.g.
 * an inline <img>/<video>/<audio> tag keyed on this exact string). Extend
 * deliberately, not by removing the check.
 */
export const ALLOWED_SEND_CONTENT_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "audio/mpeg",
  "audio/mp4",
  "audio/webm",
  "audio/ogg",
  "application/pdf",
  "text/plain",
  "text/csv",
  "text/markdown",
  "text/calendar",
  "application/json",
  "application/octet-stream",
];

export function isAllowedSendContentType(contentType: string): boolean {
  return ALLOWED_SEND_CONTENT_TYPES.includes(contentType);
}

/** The fingerprint of an armored public key, upper-case hex (the case Salt serves and binds into AAD). */
export async function fingerprintOf(armoredPublicKey: string): Promise<string> {
  return (await openpgp.readKey({ armoredKey: armoredPublicKey })).getFingerprint().toUpperCase();
}
