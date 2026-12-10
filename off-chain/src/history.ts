import { type Asset, deserializeAddress, deserializeDatum, networkConfig, type UTxO } from "@meshsdk/core";

import { unitOf, type Vault } from "./vault.js";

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
   * script address or the treasury besides this vault's own outputs (a joint
   * spend of two vaults does, and so may a payment to a script). Amounts are left out: the outputs also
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
   * rule state that transaction wrote; absent when that datum holds none.
   */
  budgetUsed?: bigint;
  /**
   * Whose signatures the rule required for the spend to be accepted: the
   * agent's always, and the owner's too above the co-sign amount. The owner
   * part is known only for spends under the vault's current rule instance,
   * whose co-sign amount this client knows; for earlier instances (before a
   * limits change) it is "unknown".
   */
  ownerRequired: boolean | "unknown";
};

/** A vault's spends and whether the reading could be checked as complete. */
export type VaultHistory = {
  spends: VaultSpend[];
  /** True when every check below passed; the export says so either way. */
  complete: boolean;
  /** What could not be checked or was missing, for people to read. */
  gaps: string[];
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
  return (await vaultHistory(vault, treasury)).spends;
}

/**
 * `vaultSpends` with a completeness check, for the disbursement trail. A
 * provider can return a partial address history or an empty transaction on a
 * failed page; the reading is complete only when every transaction read had
 * outputs and the chain of NFT outputs found ends at the vault's current
 * output. A closed vault's last link is not checked against its close.
 */
export async function vaultHistory(vault: Vault, treasury: string): Promise<VaultHistory> {
  const gaps: string[] = [];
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
  let lastLink: string | undefined;
  for (const tx of txs) {
    const outputs = await vault.input.provider.fetchUTxOs(tx.hash);
    if (outputs.length === 0) gaps.push(`transaction ${tx.hash} came back without outputs`);
    const after = outputs.find(holdsNft);
    if (!after) continue;
    lastLink = tx.hash;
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
      ...ruleStateIn(after, vault.ruleHash, outflow, vault.deployment.cosignAbove),
    });
  }
  const current = await vault.read();
  if (current && current.utxo.input.txHash !== lastLink) {
    gaps.push("the vault's current output is not the last one read: the history is missing transactions");
  }
  if (!current) gaps.push("the vault is closed: the end of its history is not checked");
  return { spends, complete: gaps.length === 0, gaps };
}

/**
 * The rule state a vault output's datum holds: the first spender's entry, as
 * vaults list their rule first. Its key is the rule instance that wrote it.
 */
function ruleStateIn(
  u: UTxO,
  currentRule: string,
  outflow: bigint,
  cosignAbove: bigint,
): Pick<VaultSpend, "budgetUsed" | "ownerRequired"> {
  type Json = { fields?: Json[]; map?: { k: Json; v: Json }[]; bytes?: string; int?: number | bigint };
  try {
    const entry = deserializeDatum<Json>(u.output.plutusData!).fields?.[0]?.map?.[0];
    const acc = entry?.v.fields?.[1]?.int;
    return {
      budgetUsed: acc === undefined ? undefined : BigInt(acc),
      ownerRequired: entry?.k.bytes === currentRule ? outflow > cosignAbove : "unknown",
    };
  } catch {
    // Not a wallet datum this client can read.
    return { budgetUsed: undefined, ownerRequired: "unknown" };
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
  signersRequired: string;
};

/** The trail rows of a vault's spends: every value as text, ready for CSV or JSON. */
export function trailRows(vaultName: string, spends: VaultSpend[]): TrailRow[] {
  return spends.map((s) => ({
    vault: vaultName,
    time: s.time === undefined ? "" : new Date(s.time).toISOString(),
    transaction: s.txHash,
    payee: s.recipients.length === 0 ? "undetermined" : s.recipients.join(" "),
    unit: s.unit,
    amount: s.payout.toString(),
    fee: s.fee.toString(),
    budgetUsed: s.budgetUsed === undefined ? "" : s.budgetUsed.toString(),
    signersRequired: s.ownerRequired === "unknown" ? "agent; owner unknown" : s.ownerRequired ? "agent+owner" : "agent",
  }));
}

const TRAIL_COLUMNS: (keyof TrailRow)[] = ["vault", "time", "transaction", "payee", "unit", "amount", "fee", "budgetUsed", "signersRequired"];

/**
 * RFC 4180 CSV of trail rows, with a header line. A cell a spreadsheet would
 * read as a formula (starting with =, +, -, @, tab or carriage return) is
 * prefixed with an apostrophe so it stays text; JSON keeps the original.
 */
export function trailCsv(rows: TrailRow[]): string {
  const text = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
  const cell = (raw: string) => {
    const v = text(raw);
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  return [TRAIL_COLUMNS.join(","), ...rows.map((r) => TRAIL_COLUMNS.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}

/** A vault name as a file name part: letters, digits, dot, dash and underscore only. */
export function trailFileName(vaultName: string): string {
  // No separator survives, so the name stays inside the chosen directory.
  return `trail-${vaultName.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}
