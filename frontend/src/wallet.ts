import { addWitnesses, type Cip30WalletApi } from "@meshsdk/core";

// The owner's browser wallet (CIP-30). It signs fleet changes and co-signs
// refills; the console never sees a key.

export type ConnectedWallet = { name: string; api: Cip30WalletApi };

type Cip30Entry = { name?: string; enable(): Promise<Cip30WalletApi> };

function entries(): Record<string, Cip30Entry> {
  return ((window as unknown as { cardano?: Record<string, Cip30Entry> }).cardano ?? {}) as Record<string, Cip30Entry>;
}

export function installedWallets(): string[] {
  return Object.entries(entries())
    .filter(([, w]) => typeof w?.enable === "function")
    .map(([key]) => key);
}

export async function connectWallet(name: string): Promise<ConnectedWallet> {
  const entry = entries()[name];
  if (!entry) throw new Error(`Wallet ${name} not found`);
  return { name, api: await entry.enable() };
}

/**
 * Add the owner's signature to a transaction the agent signed, then submit it
 * through the wallet, or through `fallback` when the wallet cannot submit.
 * The submit route is settled before the wallet is asked to sign, so a wallet
 * never produces a signature that cannot be used.
 */
export async function signAndSubmitPartial(
  wallet: ConnectedWallet,
  partialTx: string,
  fallback?: (tx: string) => Promise<string>,
): Promise<string> {
  const submit = wallet.api.submitTx ? (tx: string) => wallet.api.submitTx!(tx) : fallback;
  if (!submit) throw new Error(`${wallet.name} cannot submit transactions and no other route is set`);
  const witnessSet = await wallet.api.signTx(partialTx, true);
  return submit(await addWitnesses(partialTx, witnessSet));
}
