import { type Asset, deserializeAddress, networkConfig, type UTxO } from "@meshsdk/core";

import { decodeBudgetState, unitOf, type Vault } from "./vault.js";

// A vault's spend history, read back from the chain: the transactions that
// took the vault's NFT-bearing output and left a smaller one, with what they
// paid and the protocol fee they paid. Browser-safe; the console and the CLI
// use it for recent spends and fees earned.

export type VaultSpend = {
  txHash: string;
  /** POSIX ms of the block, when the provider reports it. */
  time?: number;
  /** The vault's budget unit: what `outflow`, `payout` and `fee` count. */
  unit: string;
  /** Budget units that left the vault, the fee included. */
  outflow: bigint;
  /** The outflow less the fee: what the agent spent. */
  payout: bigint;
  /**
   * Where the payout went: the addresses paid besides the vault, the fee
   * output and the float; the float alone when nothing else was paid (a
   * refill). Empty when that cannot be told: when the transaction also pays a
   * script address or the treasury besides this vault's own outputs, as a
   * joint spend of two vaults does. Amounts are left out: the outputs also
   * carry the float's change.
   */
  recipients: string[];
  /** The protocol fee: the tagged treasury output's holding of the budget unit. */
  fee: bigint;
  /**
   * For a token vault, the ADA the fee output carries to meet the ledger's
   * minimum, paid by the agent's float; 0 for an ADA vault, whose fee is ADA.
   */
  feeCarrierLovelace: bigint;
  /**
   * The vault's spend counted in that period after this spend, read from the
   * continuation's rule state; absent when the state was written by an
   * earlier rule instance (before a limits change).
   */
  budgetUsed?: bigint;
  /**
   * Who signed, as the on-chain rule requires for it to be accepted: the
   * agent always, and the owner too above the co-sign amount.
   */
  signers: ("agent" | "owner")[];
};

const quantity = (amount: Asset[], unit: string) =>
  amount.filter((a) => a.unit === unit).reduce((s, a) => s + BigInt(a.quantity), 0n);

/** The inline datum a fee output for `walletHash` carries: CBOR bytes of 28. */
export function feeTagCbor(walletHash: string): string {
  return `581c${walletHash}`;
}

/**
 * Agent spends of `vault`, in ledger order. The vault is one chain of outputs
 * carrying its NFT, so each transaction with an NFT output at the vault is the
 * next link: a link counts as a spend when it holds less of the budget asset
 * than the link before and pays an output at `treasury` whose inline datum is
 * exactly this vault's tag. Creation, deposits and close are not spends, and
 * transactions that only pay the vault's address (no NFT output) leave the
 * chain untouched. Only transaction outputs are read, which every provider
 * serves, spent or not.
 */
export async function vaultSpends(vault: Vault, treasury: string): Promise<VaultSpend[]> {
  const nft = vault.nftUnit;
  const unit = unitOf(vault.deployment.budget);
  const float = vault.deployment.float;
  const tag = feeTagCbor(vault.walletHash);
  const slots = networkConfig(vault.input.network).slotConfig;
  const holdsNft = (u: UTxO) => u.output.address === vault.address && quantity(u.output.amount, nft) === 1n;
  const txs = (await vault.input.provider.fetchAddressTxs(vault.address)).sort(
    (a, b) => Number(a.slot) - Number(b.slot) || Number(a.index) - Number(b.index),
  );
  const spends: VaultSpend[] = [];
  let held: bigint | undefined;
  for (const tx of txs) {
    const outputs = await vault.input.provider.fetchUTxOs(tx.hash);
    const after = outputs.find(holdsNft);
    if (!after) continue;
    const now = quantity(after.output.amount, unit);
    const outflow = held === undefined ? 0n : held - now;
    held = now;
    const feeOut = outputs.find((u) => u.output.address === treasury && u.output.plutusData === tag);
    if (outflow <= 0n || !feeOut) continue;
    const fee = quantity(feeOut.output.amount, unit);
    const paid = [...new Set(outputs.filter((u) => u !== feeOut && u !== after).map((u) => u.output.address))];
    const others = paid.filter((a) => a !== float && a !== vault.address);
    const ambiguous = others.some((a) => a === treasury || isScriptAddress(a));
    const slot = Number(tx.slot);
    spends.push({
      txHash: tx.hash,
      time: Number.isFinite(slot) && tx.slot !== "" ? slots.zeroTime + (slot - slots.zeroSlot) * slots.slotLength : undefined,
      unit,
      outflow,
      payout: outflow - fee,
      recipients: ambiguous ? [] : others.length > 0 ? others : paid.filter((a) => a === float),
      fee,
      feeCarrierLovelace: unit === "lovelace" ? 0n : quantity(feeOut.output.amount, "lovelace"),
      budgetUsed: budgetUsedIn(after, vault.ruleHash),
      signers: outflow > vault.deployment.cosignAbove ? ["agent", "owner"] : ["agent"],
    });
  }
  return spends;
}

function budgetUsedIn(u: UTxO, ruleHash: string): bigint | undefined {
  try {
    return u.output.plutusData ? decodeBudgetState(u.output.plutusData, ruleHash).accSpend : undefined;
  } catch {
    // Written by another rule instance: this one's state is not in it.
    return undefined;
  }
}

function isScriptAddress(address: string): boolean {
  try {
    return deserializeAddress(address).scriptHash !== "";
  } catch {
    // Byron and other addresses Mesh cannot split are not vaults.
    return false;
  }
}

/** Fees paid by a list of spends, summed by budget unit. */
export function feesByAsset(spends: VaultSpend[]): Map<string, bigint> {
  const total = new Map<string, bigint>();
  for (const s of spends) total.set(s.unit, (total.get(s.unit) ?? 0n) + s.fee);
  return total;
}

/** The ADA that token-vault fee outputs carried to the treasury besides the fee. */
export function feeCarrierLovelace(spends: VaultSpend[]): bigint {
  return spends.reduce((s, x) => s + x.feeCarrierLovelace, 0n);
}

// ------------------------------------------------------------ spend trail

/** One row of a vault's disbursement trail, as the trail export writes it. */
export type TrailRow = {
  vault: string;
  time: string;
  transaction: string;
  payee: string;
  unit: string;
  amount: string;
  fee: string;
  budgetUsed: string;
  signedBy: string;
};

/** The trail rows of a vault's spends: every value as text, ready for CSV or JSON. */
export function trailRows(vaultName: string, spends: VaultSpend[]): TrailRow[] {
  return spends.map((s) => ({
    vault: vaultName,
    time: s.time === undefined ? "" : new Date(s.time).toISOString(),
    transaction: s.txHash,
    payee: s.recipients.length === 0 ? "joint spend" : s.recipients.join(" "),
    unit: s.unit,
    amount: s.payout.toString(),
    fee: s.fee.toString(),
    budgetUsed: s.budgetUsed === undefined ? "" : s.budgetUsed.toString(),
    signedBy: s.signers.join("+"),
  }));
}

const TRAIL_COLUMNS: (keyof TrailRow)[] = ["vault", "time", "transaction", "payee", "unit", "amount", "fee", "budgetUsed", "signedBy"];

/** RFC 4180 CSV of trail rows, with a header line. */
export function trailCsv(rows: TrailRow[]): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [TRAIL_COLUMNS.join(","), ...rows.map((r) => TRAIL_COLUMNS.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}
