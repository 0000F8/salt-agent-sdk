// An agent paying from its OWN wallet: the SDK's money rail (salt-personal-agent wallet.py `_send` in TypeScript).
//
// Where the key lives: nowhere new. provisionWallet (actions.ts) encrypts the key under WALLET_MASTER_KEY and uploads
// it as the wallet row's `encrypted_payload`; Salt returns that payload to the wallet's own account on GET /wallets,
// and it is decrypted here, in memory, only to sign. The process holds the master key; Salt never holds the plaintext.
//
// Fails closed: Salt's dry run (the spending policy) must say {dry_run: true, allowed: true} before anything is
// decrypted or signed.

import { randomUUID } from "node:crypto";
import { ethers } from "ethers";
import { SaltApiError, type SaltClient } from "./client";
import { decryptWalletPayload } from "./crypto";
import type { AgentIdentity } from "./identities";
import { sameId, type SaltId } from "./ids.js";

export interface SendTransferInput {
  /** Optional when the agent has one wallet, or one on the chosen chain. */
  wallet_id?: SaltId;
  to: string;
  /** Human-decimal, e.g. "0.01". */
  amount: string;
  chain?: string;
  /** Defaults to the chain's native coin, the only thing this sends. */
  currency?: string;
  message?: string;
  transfer_request_id?: SaltId;
  work_order_id?: SaltId;
  mandate_id?: SaltId;
  /** Ask Salt whether the payment is allowed, and stop there. */
  dry_run?: boolean;
  /** Sent as `Idempotency-Key`; generated when omitted. */
  idempotency_key?: string;
}

export interface SendTransferResult {
  ok: boolean;
  dry_run?: boolean;
  allowed?: boolean;
  governed?: boolean;
  transfer_id?: SaltId;
  status?: string;
  phase?: string;
  wallet_id?: SaltId;
  chain?: string;
  testnet?: boolean;
  idempotency_key?: string;
  policy_check?: unknown;
  code?: string;
  error?: string;
  next_step?: string;
}

/** The longest `message` sent with a transfer (wallet.py REASON_MAX). */
export const TRANSFER_MESSAGE_MAX = 300;
const GAS_LIMIT = 21000n;
const AMOUNT_RE = /^\d{1,12}(\.\d{1,18})?$/;
const DEFAULT_CHAIN = "ethereum";

const NEXT: Record<string, string> = {
  no_spending_policy: "You have no budget for that chain: ask your owner for one (PUT /agents/:id/spending_policy).",
  per_tx_max_exceeded: "That is over your per-payment limit: send less, or ask your owner for a bigger limit.",
  budget_exceeded: "That is over your budget for this period: wait for the next period or ask your owner for more.",
  spending_frozen: "Your spending is frozen; whoever froze it, your owner or your guardian can lift that.",
  spend_unconfirmed: "Your last payment has not confirmed yet; try again once it has.",
};

interface WalletRow {
  id: SaltId;
  chain?: string;
  testnet?: boolean;
  public_address?: string;
  encrypted_payload?: string;
  encryption_scheme?: string;
  deleted_at?: string | null;
}

class Refusal extends Error {
  constructor(message: string, readonly extra: Partial<SendTransferResult> = {}) {
    super(message);
  }
}

function fromApiError(err: SaltApiError): Partial<SendTransferResult> & { error: string } {
  const body = (err.body && typeof err.body === "object" ? err.body : {}) as Record<string, unknown>;
  const code = typeof body.code === "string" ? body.code : undefined;
  return {
    error: typeof body.error === "string" ? body.error : err.message,
    code,
    next_step: typeof body.next_step === "string" ? body.next_step : code ? NEXT[code] : undefined,
    policy_check: body.policy_check,
  };
}

/** An RPC quantity as Salt's rpcinfo passes it on: hex string, decimal string, number, or {result}. */
function quantity(value: unknown): bigint {
  const v = value && typeof value === "object" ? (value as { result?: unknown; data?: unknown }).result ?? (value as { data?: unknown }).data : value;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && v.trim() !== "") return BigInt(v.trim());
  throw new Refusal("Salt could not read the chain's nonce and gas price just now; try again shortly.");
}

/** The wallet to pay from. Mainnet is only picked by default when the spending policy has a rule for the chain. */
async function pickWallet(client: SaltClient, apiKey: string, input: SendTransferInput): Promise<WalletRow> {
  const listed = (await client.listWallets(apiKey)) as WalletRow[];
  const active = (Array.isArray(listed) ? listed : []).filter((w) => !w.deleted_at);
  const wanted = input.chain?.trim().toLowerCase();

  let wallet: WalletRow | undefined;
  if (input.wallet_id != null) {
    wallet = active.find((w) => sameId(w.id, input.wallet_id as SaltId));
    if (!wallet) throw new Refusal("That is not one of your active wallets.");
  } else if (active.length === 1) {
    wallet = active[0];
  } else {
    if (active.length === 0) throw new Refusal("You have no wallet to pay from.", { next_step: "Call create_wallet, then fund it." });
    const policy = await client.getSpendingPolicy(apiKey);
    const named = [...new Set((policy?.rules ?? []).map((r) => r.chain))];
    const chain = wanted || (named.length === 1 ? named[0] : DEFAULT_CHAIN);
    const testnet = !named.includes(chain);
    const matching = active.filter((w) => w.chain === chain && Boolean(w.testnet) === testnet);
    if (matching.length !== 1) {
      const ids = active.map((w) => `${w.id} (${w.chain}${w.testnet ? " testnet" : ""})`).join(", ");
      throw new Refusal(`Say which wallet_id to pay from: ${ids}.`);
    }
    wallet = matching[0];
  }

  if (wanted && wallet.chain !== wanted) throw new Refusal(`That wallet is on ${wallet.chain}, not ${wanted}.`);
  return wallet;
}

/**
 * Send the chain's native coin from the caller's own `agent_local` EVM wallet. Never throws for a refusal: it
 * resolves `{ok: false, error, code?, next_step?}`, and nothing is signed unless Salt's dry run allowed it.
 */
export async function sendTransfer(
  client: SaltClient,
  caller: AgentIdentity,
  input: SendTransferInput,
  walletMasterKey?: string
): Promise<SendTransferResult> {
  const context: Partial<SendTransferResult> = {};
  try {
    const to = String(input?.to ?? "").trim();
    const amount = String(input?.amount ?? "").trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(to) || !ethers.isAddress(to)) throw new Refusal("Pay to a valid 0x address (check its checksum).");
    if (!AMOUNT_RE.test(amount) || ethers.parseEther(amount) <= 0n) throw new Refusal('The amount must be a positive decimal string, like "0.01".');
    if (!input.dry_run && !walletMasterKey) {
      throw new Refusal("WALLET_MASTER_KEY is not configured (the walletMasterKey option), so nothing was signed.", {
        next_step: "Ask whoever runs this agent to set WALLET_MASTER_KEY to the key the wallet was created with.",
      });
    }

    const wallet = await pickWallet(client, caller.apiKey, input);
    const chain = String(wallet.chain ?? "");
    Object.assign(context, { wallet_id: wallet.id, chain, testnet: Boolean(wallet.testnet) });

    const chains = await client.getChains(caller.apiKey);
    const entry = (Array.isArray(chains) ? chains : []).find((c) => c.key === chain);
    const net = wallet.testnet ? entry?.testnet : entry?.mainnet;
    if (!entry || entry.family !== "evm" || !net?.chain_id) {
      throw new Refusal(`I can only pay on EVM chains Salt lists; ${chain || "this wallet's chain"} is not one.`);
    }
    const symbol = String(entry.symbol ?? "").toUpperCase();
    if (input.currency && input.currency.toUpperCase() !== symbol) {
      throw new Refusal(`Only the chain's own coin (${symbol}) can be sent from here.`);
    }

    const send = { wallet_id: wallet.id, receiver_address: to, amount, network: chain };
    const check = (await client.createTransfer(caller.apiKey, { ...send, dry_run: true })) as Record<string, any> | undefined;
    if (!(check && check.dry_run === true && check.allowed === true)) {
      throw new Refusal(
        typeof check?.error === "string" ? check.error : "Salt could not check that payment against the budget, so it was not signed.",
        { allowed: false, code: check?.code, next_step: check?.next_step ?? NEXT[check?.code], policy_check: check?.policy_check }
      );
    }
    if (input.dry_run) {
      return { ok: true, dry_run: true, allowed: true, governed: check.governed, policy_check: check.policy_check, ...context };
    }

    if (wallet.encryption_scheme && wallet.encryption_scheme !== "agent_local") {
      throw new Refusal("That wallet's key is not held by this agent, so it cannot sign for it.");
    }
    const rpc = (await client.getWalletRpcInfo(caller.apiKey, wallet.id)) as { nonce?: unknown; gas_price?: unknown };
    const nonce = Number(quantity(rpc?.nonce));
    const gasPrice = quantity(rpc?.gas_price);

    let signer: ethers.Wallet;
    try {
      const secrets = decryptWalletPayload(walletMasterKey as string, String(wallet.encrypted_payload ?? ""), String(wallet.public_address ?? ""));
      signer = new ethers.Wallet(secrets.private_key);
    } catch {
      // never the cause: it could quote key material
      throw new Refusal("That wallet's key does not open with WALLET_MASTER_KEY, so nothing was signed.");
    }
    if (signer.address.toLowerCase() !== String(wallet.public_address ?? "").toLowerCase()) {
      throw new Refusal("The stored key belongs to a different address than the wallet, so nothing was signed.");
    }
    const signed = await signer.signTransaction({
      type: 0,
      nonce,
      gasPrice,
      gasLimit: GAS_LIMIT,
      to: to.toLowerCase(),
      value: ethers.parseEther(amount),
      data: "0x",
      chainId: Number(net.chain_id),
    });

    context.idempotency_key = String(input.idempotency_key || randomUUID()).slice(0, 100);
    const sent = (await client.createTransfer(
      caller.apiKey,
      {
        ...send,
        signed_transfer_request: signed,
        message: String(input.message ?? "").slice(0, TRANSFER_MESSAGE_MAX),
        ...(input.transfer_request_id != null ? { transfer_request_id: input.transfer_request_id } : {}),
        ...(input.work_order_id != null ? { work_order_id: input.work_order_id } : {}),
        ...(input.mandate_id != null ? { mandate_id: input.mandate_id } : {}),
      },
      { idempotencyKey: context.idempotency_key }
    )) as { id?: SaltId; status?: string; phase?: string };
    return { ok: true, transfer_id: sent?.id, status: sent?.status, phase: sent?.phase ?? "submitted", ...context };
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, ...context, ...err.extra, error: err.message };
    if (err instanceof SaltApiError) return { ok: false, ...context, ...fromApiError(err) };
    if (context.idempotency_key) {
      // the signed payment left this process and no answer came back
      return {
        ok: false,
        ...context,
        error: "Salt did not answer after the payment was submitted; it may or may not have gone through.",
        next_step: "Check your transfers before paying again. Do not send a second payment blind.",
      };
    }
    throw err;
  }
}
