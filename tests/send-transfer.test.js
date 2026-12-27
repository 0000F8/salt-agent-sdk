// send_transfer (transfer.ts): an agent paying from its own agent_local wallet.
const test = require("node:test");
const assert = require("node:assert");
const { randomBytes } = require("node:crypto");
const { ethers } = require("ethers");

const sdk = require("../dist/index.js");

const MASTER = randomBytes(32).toString("hex");
const TO = "0x1111111111111111111111111111111111111111";
const agent = { saltAppId: "a1", username: "a", apiKey: "agent-key", publicKey: "", privateKey: "" };
const CHAINS = [
  { key: "ethereum", family: "evm", symbol: "ETH", mainnet: { chain_id: 1 }, testnet: { chain_id: 11155111 } },
  { key: "bitcoin", family: "bitcoin", symbol: "BTC", mainnet: {}, testnet: {} },
];

function walletRow(extra = {}) {
  const w = ethers.Wallet.createRandom();
  return {
    key: w,
    row: {
      id: "w1",
      chain: "ethereum",
      testnet: true,
      public_address: w.address,
      encryption_scheme: "agent_local",
      encrypted_payload: sdk.encryptWalletPayload(MASTER, { private_key: w.privateKey }, w.address),
      ...extra,
    },
  };
}

function mockSalt({ wallets, dryRun = { status: 200, body: { dry_run: true, allowed: true, governed: false } } }) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const path = new URL(url).pathname;
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method: opts.method, path, body, headers: opts.headers });
    let status = 200;
    let answer;
    if (path === "/api/v1/wallets") answer = wallets;
    else if (path === "/api/v1/chains") answer = CHAINS;
    else if (path === "/api/v1/wallets/w1/rpcinfo") answer = { nonce: "0x3", gas_price: "0x3b9aca00", error: null };
    else if (path === "/api/v1/spending_policy") answer = { frozen: false, rules: [] };
    else if (path === "/api/v1/transfers" && body.dry_run) ({ status, body: answer } = dryRun);
    else if (path === "/api/v1/transfers") answer = { id: "t1", status: "Pending" };
    return { ok: status < 400, status, headers: { get: () => null }, json: async () => answer, text: async () => JSON.stringify(answer) };
  };
  return { calls, client: sdk.createSaltClient({ host: "https://salt.test", fetchImpl }) };
}

const actionsFor = (client, walletMasterKey = MASTER) =>
  sdk.createActions({ client, identities: {}, pgpPassphrase: "", publicWebhookUrl: "", walletMasterKey });
const pay = (client, input, key) =>
  actionsFor(client, key === undefined ? MASTER : key).execute("send_transfer", { to: TO, amount: "0.01", ...input }, agent, { depth: 0, mainChatId: null });
const transfersIn = (calls) => calls.filter((c) => c.method === "POST" && c.path === "/api/v1/transfers");

test("decryptWalletPayload inverts encryptWalletPayload and binds the address", () => {
  const secrets = { private_key: "0xabc", mnemonic: "one two" };
  const payload = sdk.encryptWalletPayload(MASTER, secrets, "0xAddr");
  assert.deepStrictEqual(sdk.decryptWalletPayload(MASTER, payload, "0xAddr"), secrets);
  assert.throws(() => sdk.decryptWalletPayload(MASTER, payload, "0xOther"));
  assert.throws(() => sdk.decryptWalletPayload(randomBytes(32).toString("hex"), payload, "0xAddr"));
});

test("send_transfer: dry run first, then a signed tx that recovers to the wallet", async () => {
  const { key, row } = walletRow();
  const { client, calls } = mockSalt({ wallets: [row] });
  const out = await pay(client, { message: "x".repeat(400), transfer_request_id: "tr1", mandate_id: "m1" });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.transfer_id, "t1");
  assert.strictEqual(out.phase, "submitted");

  const [dry, send] = transfersIn(calls);
  assert.deepStrictEqual(dry.body, { wallet_id: "w1", receiver_address: TO, amount: "0.01", network: "ethereum", dry_run: true });
  assert.ok(send.headers["Idempotency-Key"]);
  assert.strictEqual(send.headers["Idempotency-Key"], out.idempotency_key);
  assert.strictEqual(send.body.message.length, 300);
  assert.strictEqual(send.body.transfer_request_id, "tr1");
  assert.strictEqual(send.body.mandate_id, "m1");
  const tx = ethers.Transaction.from(send.body.signed_transfer_request);
  assert.strictEqual(tx.from, key.address);
  assert.strictEqual(tx.type, 0);
  assert.strictEqual(tx.nonce, 3);
  assert.strictEqual(tx.gasPrice, 1000000000n);
  assert.strictEqual(tx.gasLimit, 21000n);
  assert.strictEqual(tx.to, TO);
  assert.strictEqual(tx.value, ethers.parseEther("0.01"));
  assert.strictEqual(tx.chainId, 11155111n);
});

test("send_transfer: a refused dry run signs and sends nothing", async () => {
  const { row } = walletRow({ testnet: false });
  const { client, calls } = mockSalt({
    wallets: [row],
    dryRun: { status: 403, body: { error: "Spending is frozen for this agent.", code: "spending_frozen", dry_run: true, allowed: false } },
  });
  const out = await pay(client, {});
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.code, "spending_frozen");
  assert.match(out.error, /frozen/);
  assert.match(out.next_step, /owner/);
  assert.strictEqual(transfersIn(calls).length, 1);
  assert.ok(!calls.some((c) => c.path.endsWith("/rpcinfo")));
});

test("send_transfer: an answer that is not {dry_run, allowed} fails closed", async () => {
  const { row } = walletRow();
  const { client, calls } = mockSalt({ wallets: [row], dryRun: { status: 200, body: { id: "old-server" } } });
  const out = await pay(client, {});
  assert.strictEqual(out.ok, false);
  assert.strictEqual(transfersIn(calls).length, 1);
});

test("send_transfer: dry_run stops after the check", async () => {
  const { row } = walletRow();
  const { client, calls } = mockSalt({ wallets: [row] });
  const out = await pay(client, { dry_run: true }, null);
  assert.deepStrictEqual([out.ok, out.dry_run, out.allowed], [true, true, true]);
  assert.strictEqual(transfersIn(calls).length, 1);
});

test("send_transfer: no WALLET_MASTER_KEY refuses before any request", async () => {
  const { client, calls } = mockSalt({ wallets: [walletRow().row] });
  const out = await pay(client, {}, null);
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /WALLET_MASTER_KEY/);
  assert.strictEqual(calls.filter((c) => c.path.startsWith("/api/v1/transfers")).length, 0);
});

test("send_transfer: a key for another address, a non-EVM chain and a foreign currency are refused", async () => {
  const other = ethers.Wallet.createRandom();
  const { row } = walletRow();
  row.encrypted_payload = sdk.encryptWalletPayload(MASTER, { private_key: other.privateKey }, row.public_address);
  let salt = mockSalt({ wallets: [row] });
  let out = await pay(salt.client, {});
  assert.match(out.error, /different address/);
  assert.strictEqual(transfersIn(salt.calls).length, 1);

  salt = mockSalt({ wallets: [walletRow({ chain: "bitcoin" }).row] });
  out = await pay(salt.client, {});
  assert.match(out.error, /EVM/);
  assert.strictEqual(transfersIn(salt.calls).length, 0);

  salt = mockSalt({ wallets: [walletRow().row] });
  out = await pay(salt.client, { currency: "SALT" });
  assert.match(out.error, /ETH/);
  assert.strictEqual(transfersIn(salt.calls).length, 0);
});

test("send_transfer: with several wallets, mainnet is picked only when the policy names the chain", async () => {
  const test_ = walletRow().row;
  const main = walletRow({ id: "w2", testnet: false }).row;
  const { client } = mockSalt({ wallets: [main, test_] });
  const out = await pay(client, { dry_run: true });
  assert.strictEqual(out.wallet_id, "w1");
  assert.strictEqual(out.testnet, true);
});

test("send_transfer is listed with its schema", () => {
  const def = actionsFor({}).definitions.find((d) => d.name === "send_transfer");
  assert.deepStrictEqual(def.schema.required, ["to", "amount"]);
  for (const k of ["wallet_id", "chain", "currency", "message", "transfer_request_id", "work_order_id", "mandate_id", "dry_run"]) {
    assert.ok(def.schema.properties[k], k);
  }
});
