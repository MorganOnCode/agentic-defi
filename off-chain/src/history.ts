import {
  type Asset,
  core,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  networkConfig,
  signedKeyHashes,
  type UTxO,
} from "@meshsdk/core";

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
  /**
   * Budget units that left the vault, the fee included: the vault output this
   * transaction spent less the one it made. Absent when the spent output could
   * not be identified (the transaction could not be read in full).
   */
  outflow?: bigint;
  /** The outflow less the fee: what the agent spent; absent with `outflow`. */
  payout?: bigint;
  /**
   * Where the payout went: the addresses paid besides the vault, the fee
   * output and the float; the float alone when nothing else was paid (a
   * refill). Empty when that cannot be told: when the transaction also pays a
   * script address or the treasury besides this vault's own outputs (a joint
   * spend of two vaults does, and so may a payment to a script). Amounts are
   * left out: the outputs also carry the float's change.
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
   * Who signed: "agent" and "owner" for this vault's keys, "other" for any
   * other key; "unknown" when the provider returned neither the transaction
   * nor its required signers. Read as `signedFrom` says.
   */
  signedBy: ("agent" | "owner" | "other")[] | "unknown";
  /**
   * "witnesses": every key witness of the transaction itself. "required
   * signers": the keys its body requires, from a provider that serves the
   * transaction's record but not its bytes; the ledger accepts a transaction only
   * when each of those keys witnessed it, so each did sign, but a key that
   * signed without being required is not seen. Absent with "unknown".
   */
  signedFrom?: "witnesses" | "required signers";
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
 * A confirmed transaction's CBOR, from a provider that serves it: the
 * Blockfrost-shaped `txs/{hash}/cbor` (Blockfrost, Yaci Store) or Koios's
 * `tx_cbor`. Accepted only when it hashes to `hash`, so a provider cannot
 * substitute another transaction. Undefined when no route answers.
 */
/** What the history needs from one transaction beyond its outputs. */
type TxRead = { inputs: { txHash: string; index: number }[]; signers?: string[]; signedFrom?: "witnesses" | "required signers" };

/**
 * A transaction's inputs and signers: from its own bytes where the provider
 * serves them (Blockfrost, Koios), else from a Yaci store's transaction
 * record, which lists inputs (and a required signers field a Yaci DevKit
 * devnet leaves empty) but keeps no bytes or witnesses unless configured to.
 * Signers stay unread when neither is served.
 */
async function readTx(provider: IFetcher, hash: string): Promise<TxRead | undefined> {
  const cbor = await txCbor(provider, hash);
  if (cbor) {
    const inputs = core.deserializeTx(cbor).body().toCore().inputs.map((i) => ({ txHash: String(i.txId), index: Number(i.index) }));
    return { inputs, signers: await signedKeyHashes(cbor), signedFrom: "witnesses" };
  }
  try {
    type YaciTx = { hash?: string; inputs?: { tx_hash: string; output_index: number }[]; required_signers?: string[] | null };
    const t = (await provider.get(`txs/${hash}`)) as YaciTx | undefined;
    if (t?.hash !== hash || !Array.isArray(t.inputs)) return undefined;
    const inputs = t.inputs.map((i) => ({ txHash: i.tx_hash, index: Number(i.output_index) }));
    // An agent spend always requires the agent's key, so an empty list is a
    // field the store did not fill, not a transaction no key had to sign.
    const required = t.required_signers ?? [];
    return required.length > 0 ? { inputs, signers: required, signedFrom: "required signers" } : { inputs };
  } catch {
    // Not a provider with that route.
    return undefined;
  }
}

async function txCbor(provider: IFetcher, hash: string): Promise<string | undefined> {
  const routes = [
    async () => ((await provider.get(`txs/${hash}/cbor`)) as { cbor?: string } | undefined)?.cbor,
    async () => {
      const rows = (await provider.get(`tx_cbor?_tx_hashes=%7B${hash}%7D`)) as { tx_hash?: string; cbor?: string }[] | undefined;
      return Array.isArray(rows) ? rows.find((r) => r.tx_hash === hash)?.cbor : undefined;
    },
  ];
  for (const route of routes) {
    try {
      const cbor = await route();
      if (typeof cbor === "string" && core.deserializeTx(cbor).getId() === hash) return cbor;
    } catch {
      // This provider does not serve that route; try the next.
    }
  }
  return undefined;
}

/**
 * Agent spends of `vault`, in ledger order: see `vaultHistory`.
 */
export async function vaultSpends(vault: Vault, treasury: string): Promise<VaultSpend[]> {
  return (await vaultHistory(vault, treasury)).spends;
}

/**
 * A vault's disbursement history, read from the chain. The vault is one
 * chain of outputs carrying its NFT; each transaction with an NFT output at
 * the vault is a link, and a link that pays an output at `treasury` whose
 * inline datum is exactly this vault's tag is an agent spend (creation,
 * deposits, limit changes and close pay no fee). Payments to the vault's
 * address without its NFT are not links.
 *
 * Each spend's outflow is the NFT output that transaction itself spent, read
 * from its inputs, less the NFT output it made; who signed comes from its key
 * witnesses, or its required signers where only those are served
 * (`readTx`). Without either reading the amounts and signers are left
 * unknown, never inferred. The reading is
 * complete only when every link's spent output is the link read before it,
 * every transaction came back with outputs, and the last link is the vault's
 * current output. A closed vault's end is not checked.
 */
export async function vaultHistory(vault: Vault, treasury: string): Promise<VaultHistory> {
  const provider = vault.input.provider;
  const gaps: string[] = [];
  const nft = vault.nftUnit;
  const unit = unitOf(vault.deployment.budget);
  const float = vault.deployment.float;
  const tag = feeTagCbor(vault.walletHash);
  const slots = networkConfig(vault.input.network).slotConfig;
  const holdsNft = (u: UTxO) => u.output.address === vault.address && quantity(u.output.amount, nft) === 1n;
  const txs = (await provider.fetchAddressTxs(vault.address)).sort(
    (a, b) => Number(a.slot) - Number(b.slot) || Number(a.index) - Number(b.index),
  );
  const spends: VaultSpend[] = [];
  let prev: { ref: string; held: bigint } | undefined;
  for (const tx of txs) {
    const outputs = await provider.fetchUTxOs(tx.hash);
    if (outputs.length === 0) gaps.push(`transaction ${tx.hash} came back without outputs`);
    const after = outputs.find(holdsNft);
    if (!after) continue;
    const now = quantity(after.output.amount, unit);
    const read = await readTx(provider, tx.hash);
    // The NFT output this link spent, and what it held.
    let before: bigint | undefined;
    if (!read) {
      gaps.push(`transaction ${tx.hash} could not be read in full: its amounts and signers are unknown`);
    } else {
      const inputs = read.inputs;
      const spent = prev ? inputs.find((i) => `${i.txHash}#${i.index}` === prev!.ref) : undefined;
      if (spent) before = prev!.held;
      else {
        for (const i of inputs) {
          const u = (await provider.fetchUTxOs(i.txHash, i.index)).find((x) => x.input.outputIndex === i.index);
          if (u && holdsNft(u)) {
            before = quantity(u.output.amount, unit);
            gaps.push(`the history read skips the transaction that made ${i.txHash}#${i.index}`);
            break;
          }
        }
        // The first link mints the NFT and spends none; any later link must.
        if (before === undefined && prev) gaps.push(`transaction ${tx.hash} spends no vault output read before it`);
      }
    }
    prev = { ref: `${after.input.txHash}#${after.input.outputIndex}`, held: now };
    const feeOut = outputs.find((u) => u.output.address === treasury && u.output.plutusData === tag);
    if (!feeOut) continue;
    const fee = quantity(feeOut.output.amount, unit);
    const outflow = before === undefined ? undefined : before - now;
    const paid = [...new Set(outputs.filter((u) => u !== feeOut && u !== after).map((u) => u.output.address))];
    const others = paid.filter((a) => a !== float && a !== vault.address);
    const ambiguous = others.some((a) => a === treasury || isScriptAddress(a));
    const slot = Number(tx.slot);
    spends.push({
      txHash: tx.hash,
      time: Number.isFinite(slot) && tx.slot !== "" ? slots.zeroTime + (slot - slots.zeroSlot) * slots.slotLength : undefined,
      unit,
      outflow,
      payout: outflow === undefined ? undefined : outflow - fee,
      recipients: ambiguous ? [] : others.length > 0 ? others : paid.filter((a) => a === float),
      fee,
      feeCarrierLovelace: unit === "lovelace" ? 0n : quantity(feeOut.output.amount, "lovelace"),
      budgetUsed: budgetUsedIn(after),
      signedBy: read?.signers ? signerRoles(read.signers, vault) : "unknown",
      signedFrom: read?.signedFrom,
    });
  }
  const current = await vault.read();
  if (current && current.utxo.input.txHash !== prev?.ref.split("#")[0]) {
    gaps.push("the vault's current output is not the last one read: the history is missing transactions");
  }
  if (!current) gaps.push("the vault is closed: the end of its history is not checked");
  return { spends, complete: gaps.length === 0, gaps };
}

/** The roles of the keys that signed a transaction. */
function signerRoles(keys: string[], vault: Vault): ("agent" | "owner" | "other")[] {
  const roles = keys.map((k): "agent" | "owner" | "other" => (k === vault.deployment.agent ? "agent" : k === vault.deployment.owner ? "owner" : "other"));
  return [...new Set(roles)].sort((a, b) => ["agent", "owner", "other"].indexOf(a) - ["agent", "owner", "other"].indexOf(b));
}

/**
 * The spend count a vault output's datum holds: the first spender's entry,
 * as vaults list their rule first.
 */
function budgetUsedIn(u: UTxO): bigint | undefined {
  type Json = { fields?: Json[]; map?: { k: Json; v: Json }[]; bytes?: string; int?: number | bigint };
  try {
    const acc = deserializeDatum<Json>(u.output.plutusData!).fields?.[0]?.map?.[0]?.v.fields?.[1]?.int;
    return acc === undefined ? undefined : BigInt(acc);
  } catch {
    // Not a wallet datum this client can read.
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
  /** Empty when the transaction could not be read in full. */
  amount: string;
  fee: string;
  budgetUsed: string;
  /** e.g. "agent", "agent+owner", or "unknown". */
  signedBy: string;
  /** "witnesses", "required signers" or empty: see `VaultSpend.signedFrom`. */
  signedFrom: string;
  /** "yes" when the whole history read was checked as complete, else "no". */
  historyComplete: string;
};

/** The trail rows of a vault's history: every value as text, ready for CSV or JSON. */
export function trailRows(vaultName: string, history: VaultHistory): TrailRow[] {
  return history.spends.map((s) => ({
    vault: vaultName,
    time: s.time === undefined ? "" : new Date(s.time).toISOString(),
    transaction: s.txHash,
    payee: s.recipients.length === 0 ? "undetermined" : s.recipients.join(" "),
    unit: s.unit,
    amount: s.payout === undefined ? "" : s.payout.toString(),
    fee: s.fee.toString(),
    budgetUsed: s.budgetUsed === undefined ? "" : s.budgetUsed.toString(),
    signedBy: s.signedBy === "unknown" ? "unknown" : s.signedBy.join("+"),
    signedFrom: s.signedFrom ?? "",
    historyComplete: history.complete ? "yes" : "no",
  }));
}

const TRAIL_COLUMNS: (keyof TrailRow)[] = [
  "vault",
  "time",
  "transaction",
  "payee",
  "unit",
  "amount",
  "fee",
  "budgetUsed",
  "signedBy",
  "signedFrom",
  "historyComplete",
];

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

/**
 * A vault name as a file name part: letters, digits, dot, dash and underscore
 * only, so no separator survives and the file stays in the chosen directory.
 * A name that had to change also gets a short hash of the original, so two
 * names that change to the same text ("team A", "team_A") keep two files.
 */
export function trailFileName(vaultName: string): string {
  const safe = vaultName.replace(/[^A-Za-z0-9._-]/g, "_");
  return safe === vaultName ? `trail-${safe}` : `trail-${safe}-${fnv1a(vaultName)}`;
}

/** FNV-1a, 32 bits, of a string's UTF-8 bytes, as 8 hex digits. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}
