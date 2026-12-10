import { type Asset, networkConfig, type UTxO } from "@meshsdk/core";

import { unitOf, type Vault } from "./vault.js";

// A vault's spend history, read back from the chain: the transactions that
// took the vault's NFT-bearing output and left a smaller one, with what they
// paid and the protocol fee they paid. Browser-safe; the console and the CLI
// use it for recent spends and fees earned.

export type VaultSpend = {
  txHash: string;
  /** POSIX ms of the block, when the provider reports it. */
  time?: number;
  /** Budget units that left the vault, the fee included. */
  outflow: bigint;
  /** Where the payout went: every address paid besides the vault and the fee output. */
  recipients: { address: string; amount: Asset[] }[];
  /** The tagged treasury output's value: the protocol fee, by asset. */
  fee: Asset[];
};

const quantity = (amount: Asset[], unit: string) =>
  amount.filter((a) => a.unit === unit).reduce((s, a) => s + BigInt(a.quantity), 0n);

/** The inline datum a fee output for `walletHash` carries: CBOR bytes of 28. */
export function feeTagCbor(walletHash: string): string {
  return `581c${walletHash}`;
}

/**
 * Agent spends of `vault`, oldest first. The vault is one chain of outputs
 * carrying its NFT, so each transaction's NFT output is the next one's input:
 * a transaction counts when its NFT output at the vault holds less of the
 * budget asset than the one before and it pays an output at `treasury` whose
 * inline datum is exactly this vault's tag. Creation, deposits and close are
 * not spends. Only transaction outputs are read, which every provider serves.
 */
export async function vaultSpends(vault: Vault, treasury: string): Promise<VaultSpend[]> {
  const nft = vault.nftUnit;
  const unit = unitOf(vault.deployment.budget);
  const tag = feeTagCbor(vault.walletHash);
  const slots = networkConfig(vault.input.network).slotConfig;
  const holdsNft = (u: UTxO) => u.output.address === vault.address && quantity(u.output.amount, nft) === 1n;
  const txs = (await vault.input.provider.fetchAddressTxs(vault.address)).sort((a, b) => Number(a.slot) - Number(b.slot));
  const spends: VaultSpend[] = [];
  let held: bigint | undefined;
  for (const tx of txs) {
    const outputs = await vault.input.provider.fetchUTxOs(tx.hash);
    const after = outputs.find(holdsNft);
    if (!after) {
      held = undefined;
      continue;
    }
    const now = quantity(after.output.amount, unit);
    const outflow = held === undefined ? 0n : held - now;
    held = now;
    const feeOut = outputs.find((u) => u.output.address === treasury && u.output.plutusData === tag);
    if (outflow <= 0n || !feeOut) continue;
    const recipients = new Map<string, Asset[]>();
    for (const u of outputs) {
      if (u === feeOut || u === after) continue;
      recipients.set(u.output.address, [...(recipients.get(u.output.address) ?? []), ...u.output.amount]);
    }
    const slot = Number(tx.slot);
    spends.push({
      txHash: tx.hash,
      time: Number.isFinite(slot) && tx.slot !== "" ? slots.zeroTime + (slot - slots.zeroSlot) * slots.slotLength : undefined,
      outflow,
      recipients: [...recipients].map(([address, amount]) => ({ address, amount })),
      fee: feeOut.output.amount,
    });
  }
  return spends;
}

/** Fees paid by a list of spends, summed by asset. */
export function feesByAsset(spends: VaultSpend[]): Map<string, bigint> {
  const total = new Map<string, bigint>();
  for (const s of spends) for (const a of s.fee) total.set(a.unit, (total.get(a.unit) ?? 0n) + BigInt(a.quantity));
  return total;
}
