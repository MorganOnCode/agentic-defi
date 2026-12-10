// Devnet helpers for the vault integration test: funded throwaway wallets, a
// builder whose evaluator lets a failing attack reach the node, and polling.

import {
  type BuiltTx,
  type IEvaluator,
  MeshWallet,
  type NetworkInput,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";

import { resolveNetwork } from "../src/node.js";

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 90,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

export type Account = { wallet: MeshWallet; address: string; keyHash: string };

/** A fresh wallet funded from the devnet faucet (amounts in ADA). */
export async function fundedAccount(provider: YaciProvider, ada: string[]): Promise<Account> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const amount of ada) await provider.addressTopup(address, amount);
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (u) => u.length >= ada.length,
  );
  const { deserializeAddress } = await import("@meshsdk/core");
  return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

export async function devnetNetwork(provider: YaciProvider, indexerUrl: string, adminUrl: string): Promise<NetworkInput> {
  return resolveNetwork(
    { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl } },
    provider,
  );
}

/** Sign with the payer (and any extra wallets), submit, wait. Returns the hash. */
export async function submit(provider: YaciProvider, built: BuiltTx, extra: MeshWallet[] = []): Promise<string> {
  await built.sign();
  for (const w of extra) await built.sign({ signers: w });
  await built.submit();
  await waitForHash(provider, built.txHash);
  return built.txHash;
}

export async function waitForHash(provider: YaciProvider, txHash: string): Promise<void> {
  await poll(
    async () => {
      try {
        return (await provider.fetchUTxOs(txHash)).length > 0;
      } catch {
        return false;
      }
    },
    (ok) => ok,
    120,
    1000,
  );
}

/**
 * An evaluator for attack transactions: it asks the real one first and, when a
 * script fails there, gives every redeemer a fixed budget instead of throwing.
 * The transaction is then built and signed as usual and goes to the node, so
 * the test shows the ledger itself refusing it, not only the local evaluator.
 */
export class LetThroughEvaluator implements IEvaluator {
  readonly acceptsKnownUtxos = true;
  failed = false;

  constructor(private readonly inner: IEvaluator) {}

  async evaluateTx(tx: string, additionalUtxos?: UTxO[], additionalTxs?: string[]) {
    try {
      return await this.inner.evaluateTx(tx, additionalUtxos, additionalTxs);
    } catch {
      this.failed = true;
      const redeemers = deserializeTx(tx).witnessSet().redeemers()?.values() ?? [];
      const tags = ["SPEND", "MINT", "CERT", "REWARD", "VOTE", "PROPOSE"] as const;
      // 1/redeemers of the per-transaction limits on a public network.
      const n = Math.max(redeemers.length, 1);
      return redeemers.map((r) => ({
        tag: tags[Number(r.tag())] ?? "SPEND",
        index: Number(r.index()),
        budget: { mem: Math.floor(14_000_000 / n), steps: Math.floor(10_000_000_000 / n) },
      }));
    }
  }
}
