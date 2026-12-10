import {
  type BuiltTx,
  core,
  deserializeDatum,
  networkConfig,
  output,
  resolveScriptHash,
  serializeRewardAddress,
  signedKeyHashes,
  TxBuilder,
  type TxWallet,
} from "@meshsdk/core";

import {
  budgetLeft,
  type SpendQuote,
  chainTime,
  type FeeSnapshot,
  lossLimit,
  periodEnd,
  unitOf,
  type Vault,
} from "./vault.js";

// The agent's side of a vault: what it may still spend, refilling its float,
// and paying sellers from the float. Browser-safe. The agent holds one key: it
// signs vault spends and owns the float address.

/** A refill above the co-sign amount, signed by the agent, waiting for the owner. */
export type PendingCosign = {
  /** The transaction hash: the only id, so it is safe as a file name. */
  id: string;
  vault: string;
  /** Budget units paid to `to`. */
  amount: string;
  /** Budget units of the protocol fee that also leave the vault. */
  fee: string;
  /** The budget asset's unit ("lovelace" or policy id + asset name). */
  unit: string;
  to: string;
  txHash: string;
  /** The transaction with the agent's signature, CBOR hex. */
  partialTx: string;
  /** POSIX ms the transaction is valid until, as it was built. */
  validUntil: number;
  createdAt: number;
};

/** Whether `id` has the one form a pending co-sign id takes. */
export function isPendingId(id: string): boolean {
  return /^[0-9a-f]{64}$/.test(id);
}

export type AgentStatus = {
  vault: string;
  /** The budget asset's unit. */
  unit: string;
  /** Budget asset left in the current period. */
  budgetLeft: bigint;
  spentThisPeriod: bigint;
  periodEndsAt: number;
  expiresAt: number;
  /** Budget asset in the vault. */
  vaultBalance: bigint;
  /** Budget asset in the agent's float. */
  float: bigint;
  /** Lovelace in the agent's float (pays network fees; the fee's ADA for token vaults). */
  floatLovelace: bigint;
  /** The most of the budget asset a stolen agent key could still take, float included. */
  lossLimit: bigint;
  frozen: boolean;
};

export type RefillResult =
  | { status: "submitted"; txHash: string; amount: bigint; fee: bigint; networkFee: bigint }
  | { status: "needs-cosign"; pending: PendingCosign };

export type PayResult =
  | { status: "paid"; txHash: string; refill?: RefillResult }
  | { status: "needs-cosign"; pending: PendingCosign };

/** What a vault's float holds: the budget asset and lovelace. */
export async function floatHoldings(vault: Vault): Promise<{ budget: bigint; lovelace: bigint }> {
  const utxos = await vault.input.provider.fetchAddressUTxOs(vault.deployment.float);
  const sum = (unit: string) =>
    utxos
      .flatMap((u) => u.output.amount)
      .filter((a) => a.unit === unit)
      .reduce((s, a) => s + BigInt(a.quantity), 0n);
  return { budget: sum(unitOf(vault.deployment.budget)), lovelace: sum("lovelace") };
}

export class AgentClient {
  constructor(
    readonly vault: Vault,
    readonly wallet: TxWallet,
    readonly opts: {
      /** Where refills that need the owner's co-sign are handed over. */
      onCosign?: (p: PendingCosign) => Promise<void>;
      /** Float, in budget units, the agent tops up to when it refills by itself. */
      floatTarget?: bigint;
      /** Lovelace kept back in the float for network fees. */
      feeReserve?: bigint;
    } = {},
  ) {}

  private get unit(): string {
    return unitOf(this.vault.deployment.budget);
  }

  async floatHoldings(): Promise<{ budget: bigint; lovelace: bigint }> {
    return floatHoldings(this.vault);
  }

  async floatBalance(): Promise<bigint> {
    return (await this.floatHoldings()).budget;
  }

  async status(): Promise<AgentStatus> {
    const now = await chainTime(this.vault.input.provider);
    const v = await this.vault.read();
    if (!v) throw new Error(`Vault ${this.vault.deployment.name} is closed or not created`);
    const float = await this.floatHoldings();
    const left = budgetLeft(this.vault.deployment, v.state, now);
    const fleet = await this.vault.fleet.read();
    return {
      vault: this.vault.deployment.name,
      unit: this.unit,
      budgetLeft: left,
      spentThisPeriod: this.vault.deployment.maxSpend - left,
      periodEndsAt: periodEnd(now, this.vault.deployment.interval),
      expiresAt: this.vault.deployment.expiresAt,
      vaultBalance: v.balance,
      float: float.budget,
      floatLovelace: float.lovelace,
      lossLimit: lossLimit(this.vault.deployment, v.state, now, float.budget),
      frozen: fleet.frozen,
    };
  }

  /** The quote for a refill of `amount`: what leaves the vault, fee included. */
  async refillCost(amount: bigint): Promise<SpendQuote> {
    return this.vault.quote(amount);
  }

  /**
   * Refill the float from the vault. When the built transaction still needs
   * the owner's key after the agent signs, it is handed to `onCosign` for the
   * owner; otherwise it is submitted at once.
   */
  async requestRefill(amount: bigint, fees?: FeeSnapshot): Promise<RefillResult> {
    const { built, quote, validUntil } = await this.vault.prepareSpend(this.wallet, amount, { fees });
    await built.sign();
    if (built.missing.some((k) => k.keyHash === this.vault.deployment.owner)) {
      const pending: PendingCosign = {
        id: built.txHash,
        vault: this.vault.deployment.name,
        amount: amount.toString(),
        fee: quote.feeFromVault.toString(),
        unit: this.unit,
        to: this.vault.deployment.float,
        txHash: built.txHash,
        partialTx: built.partialTx,
        validUntil,
        createdAt: Date.now(),
      };
      if (this.opts.onCosign) await this.opts.onCosign(pending);
      return { status: "needs-cosign", pending };
    }
    await built.submit();
    return { status: "submitted", txHash: built.txHash, amount, fee: quote.feeFromVault, networkFee: built.fee };
  }

  /**
   * Pay a seller `amount` of the budget asset from the float. When the float
   * is short, refill it first: at least the shortfall, up to `floatTarget`
   * when the budget and the vault allow. Everything is priced from one read
   * of the fee Settings and checked before anything is submitted: the budget
   * left, the vault's balance, and the float's ADA for both network fees (the
   * refill's is capped by the vault's `maxTxFee`). A refill that needs the
   * owner's co-sign is queued through `onCosign` and returned; the payment
   * waits for it.
   */
  async pay(to: string, amount: bigint, wait: (txHash: string) => Promise<void>): Promise<PayResult> {
    const reserve = this.opts.feeReserve ?? 2_000_000n;
    const d = this.vault.deployment;
    const ada = this.unit === "lovelace";
    const float = await this.floatHoldings();
    // After a refill the float has paid the refill's network fee (at most
    // maxTxFee) and must still hold the payment and its network fee.
    const refillFee = d.maxTxFee;
    const neededBudget = ada ? amount + reserve + refillFee : amount;
    let refill: RefillResult | undefined;
    if (float.budget < (ada ? amount + reserve : amount)) {
      const fees = await this.vault.protocol.fetch();
      const shortfall = neededBudget - float.budget;
      const target = this.opts.floatTarget !== undefined && this.opts.floatTarget > float.budget
        ? this.opts.floatTarget - float.budget
        : 0n;
      const now = await chainTime(this.vault.input.provider);
      const v = await this.vault.read();
      if (!v) throw new Error(`Vault ${d.name} is closed or not created`);
      const left = budgetLeft(d, v.state, now);
      const fits = (q: SpendQuote) => q.outflow <= left && q.outflow <= v.balance;
      let want = target > shortfall ? target : shortfall;
      let quote = await this.vault.quote(want, {}, fees);
      if (!fits(quote) && want !== shortfall) {
        want = shortfall;
        quote = await this.vault.quote(want, {}, fees);
      }
      if (!fits(quote)) {
        throw new Error(
          `A refill of ${want} ${this.unit} plus its fee (${quote.feeFromVault}) exceeds the budget left this period (${left}) or the vault's balance (${v.balance})`,
        );
      }
      const floatAdaNeeded = refillFee + (ada ? 0n : quote.floatLovelace + reserve);
      if (float.lovelace < floatAdaNeeded) {
        throw new Error(`The float holds ${float.lovelace} lovelace; the refill and payment need ${floatAdaNeeded} for network fees and the fee output`);
      }
      refill = await this.requestRefill(want, fees);
      if (refill.status === "needs-cosign") return { status: "needs-cosign", pending: refill.pending };
      await wait(refill.txHash);
    } else if (!ada && float.lovelace < reserve) {
      throw new Error(`The float needs ${reserve} lovelace for the network fee; it holds ${float.lovelace}`);
    }
    const built: BuiltTx = await new TxBuilder({
      network: this.vault.input.network,
      provider: this.vault.input.provider,
    }).build([output({ address: to, value: [{ unit: this.unit, quantity: amount.toString() }] })], {
      payer: this.wallet,
    });
    await built.sign();
    await built.submit();
    return { status: "paid", txHash: built.txHash, refill };
  }
}

type CoreTxBody = ReturnType<ReturnType<typeof core.deserializeTx>["body"]>;

function quantityIn(value: { coins: bigint; assets?: Map<string, bigint> }, unit: string): bigint {
  return unit === "lovelace" ? value.coins : (value.assets?.get(unit) ?? 0n);
}

/** Inputs in the ledger's order: by transaction id, then index. */
function sortedInputs(inputs: { txId: string; index: number }[]) {
  return [...inputs].sort((a, b) => (a.txId === b.txId ? a.index - b.index : a.txId < b.txId ? -1 : 1));
}

/**
 * A wallet datum's permissions: every spender and its value except this
 * rule's own state, which a Spend updates, plus the depositors. A Spend must
 * leave these unchanged.
 */
function permissionsOf(datumCbor: string | undefined, ruleHash: string): string {
  if (!datumCbor) return "";
  type Json = { fields?: Json[]; map?: { k: Json; v: Json }[]; bytes?: string };
  const json = deserializeDatum<Json>(datumCbor);
  const spenders = (json.fields?.[0]?.map ?? []).map((p) => [p.k.bytes, p.k.bytes === ruleHash ? "state" : p.v]);
  return JSON.stringify({ spenders, depositors: json.fields?.[1] }, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
}

/**
 * Check a pending refill against the transaction the owner is asked to sign,
 * so that a signature approves that one refill and nothing else:
 * - its hash, vault, budget unit, and a live validity window no longer than
 *   the request's;
 * - every input, collateral included, is the vault's current output or the
 *   agent's float; the vault is spent with the wallet's Spend action and
 *   continues at its address with its NFT and its permissions unchanged;
 * - the vault loses exactly the amount plus the fee; one output pays the
 *   recipient exactly the amount; one tagged output pays the treasury exactly
 *   the fee; every other output goes to the float;
 * - it carries the agent's signature, names exactly the agent and the owner
 *   as signers, is for this network, mints nothing, carries no certificate,
 *   vote or proposal, and withdraws only zero from the vault's own scripts.
 * Returns the problems found; an empty list means the transaction is the
 * refill it claims to be.
 */
export async function verifyPending(vault: Vault, pending: PendingCosign, now: number): Promise<string[]> {
  const problems: string[] = [];
  const tx = core.deserializeTx(pending.partialTx);
  const body = (tx.body() as CoreTxBody).toCore();
  const inlineDatums = tx.body().outputs().map((o) => o.datum()?.asInlineData()?.toCbor());
  const d = vault.deployment;
  const unit = unitOf(d.budget);
  const provider = vault.input.provider;
  const net = networkConfig(vault.input.network);

  if (tx.getId() !== pending.txHash || pending.id !== pending.txHash) problems.push("the transaction hash does not match the request");
  if (pending.vault !== d.name) problems.push(`the request names vault ${pending.vault}, not ${d.name}`);
  if (pending.unit !== unit) problems.push("the request's budget unit is not this vault's");

  // Validity: live now, and no longer than the request says.
  const slots = net.slotConfig;
  const toMs = (slot: number) => slots.zeroTime + (slot - slots.zeroSlot) * slots.slotLength;
  const from = body.validityInterval?.invalidBefore;
  const until = body.validityInterval?.invalidHereafter;
  if (until === undefined) problems.push("it has no end of validity");
  else {
    if (toMs(Number(until)) > pending.validUntil) problems.push("it stays valid longer than the request says");
    if (toMs(Number(until)) <= now || now >= pending.validUntil) problems.push("it has expired");
  }
  if (from !== undefined && toMs(Number(from)) > now) problems.push("it is not valid yet");

  // Network.
  if (body.networkId !== undefined && Number(body.networkId) !== net.networkId) problems.push("it is for another network");
  const prefix = net.networkId === 0 ? "addr_test1" : "addr1";
  for (const o of body.outputs) if (!o.address.startsWith(prefix)) problems.push(`it pays ${o.address}, on another network`);

  const v = await vault.read();
  if (!v) {
    problems.push("the vault is closed or not created");
    return problems;
  }
  const fee = (await vault.protocol.read()).current;

  // Inputs and collateral: the vault's current output, else the float's.
  const isVaultInput = (i: { txId: string; index: number }) => i.txId === v.utxo.input.txHash && i.index === v.utxo.input.outputIndex;
  if (!body.inputs.some(isVaultInput)) problems.push("it does not spend the vault's current output");
  for (const i of [...body.inputs, ...(body.collaterals ?? [])]) {
    if (isVaultInput(i)) continue;
    const found = (await provider.fetchUTxOs(i.txId, i.index)).find((u) => u.input.outputIndex === i.index);
    if (!found) problems.push(`input ${i.txId}#${i.index} was not found`);
    else if (found.output.address !== d.float) problems.push(`it spends ${found.output.address}'s funds, not only the float's`);
  }

  // The vault's action: Spend (constructor 0, no fields) on its input.
  const vaultIndex = sortedInputs(body.inputs).findIndex(isVaultInput);
  const redeemers = tx.witnessSet().redeemers()?.values() ?? [];
  const vaultRedeemer = redeemers.find((r) => Number(r.tag()) === 0 && Number(r.index()) === vaultIndex);
  if (!vaultRedeemer || vaultRedeemer.data().toCbor() !== "d87980") problems.push("it does not spend the vault with the Spend action");

  // Continuation: one output at the vault, with its NFT and permissions.
  const vaultOut = body.outputs.filter((o) => o.address === vault.address);
  const cont = vaultOut[0];
  if (vaultOut.length !== 1 || !cont || (cont.value.assets?.get(vault.nftUnit as never) ?? 0n) !== 1n) {
    problems.push("the vault does not continue with its NFT");
  } else {
    if (permissionsOf(inlineDatums[body.outputs.indexOf(cont)], vault.ruleHash) !== permissionsOf(v.utxo.output.plutusData, vault.ruleHash)) {
      problems.push("it changes the vault's permissions");
    }
  }

  // Amounts.
  const vaultIn = BigInt(v.utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
  const left = cont ? quantityIn(cont.value, unit) : 0n;
  const expected = BigInt(pending.amount) + BigInt(pending.fee);
  if (vaultIn - left !== expected) problems.push(`the vault loses ${vaultIn - left} ${unit}, not the ${expected} requested`);
  const tag = `581c${vault.walletHash}`;
  const feeOuts = body.outputs.filter((o, i) => o.address === fee.treasury && inlineDatums[i] === tag);
  if (feeOuts.length !== 1 || quantityIn(feeOuts[0]!.value, unit) !== BigInt(pending.fee)) problems.push(`it does not pay the treasury exactly the ${pending.fee} ${unit} fee in one tagged output`);
  const payouts = body.outputs.filter((o) => o.address === pending.to && quantityIn(o.value, unit) === BigInt(pending.amount));
  if (payouts.length === 0) problems.push(`it has no output paying ${pending.to} exactly ${pending.amount} ${unit}`);
  for (const o of body.outputs) {
    if (o === cont || feeOuts.includes(o) || o === payouts[0] || o.address === d.float) continue;
    problems.push(`it pays ${o.address}, which the request does not name`);
  }

  // Signers, minting, stake and governance.
  const signed = await signedKeyHashes(pending.partialTx);
  if (!signed.includes(d.agent)) problems.push("it does not carry the agent's signature");
  const required = [...(body.requiredExtraSignatures ?? [])].map(String).sort();
  if (JSON.stringify(required) !== JSON.stringify([d.agent, d.owner].sort())) problems.push("it does not name exactly the agent and the owner as signers");
  if (body.mint && body.mint.size > 0) problems.push("it mints or burns tokens");
  if (body.certificates && body.certificates.length > 0) problems.push("it carries certificates");
  if (body.votingProcedures && body.votingProcedures.length > 0) problems.push("it votes");
  if (body.proposalProcedures && body.proposalProcedures.length > 0) problems.push("it makes a governance proposal");
  const s = vault.scripts;
  const own = new Set(
    [s.rule, s.allowList, s.feeCap].map((x) => serializeRewardAddress(resolveScriptHash(x.code, x.version), true, net.networkId)),
  );
  for (const w of body.withdrawals ?? []) {
    if (!own.has(w.stakeAddress) || w.quantity !== 0n) problems.push(`it withdraws from ${w.stakeAddress}`);
  }
  return problems;
}

/**
 * The owner's side of a pending refill: check it against the transaction
 * (see `verifyPending`), then add the owner's signature and submit. Works with
 * any wallet whose `signTx(tx, partial)` returns the full transaction (Mesh's
 * MeshWallet and BrowserWallet).
 */
export async function cosignAndSubmit(
  ownerWallet: { signTx(tx: string, partial?: boolean): Promise<string>; submitTx(tx: string): Promise<string> },
  vault: Vault,
  pending: PendingCosign,
): Promise<string> {
  const problems = await verifyPending(vault, pending, await chainTime(vault.input.provider));
  if (problems.length > 0) throw new Error(`Refusing to co-sign: ${problems.join("; ")}`);
  const signed = await ownerWallet.signTx(pending.partialTx, true);
  return ownerWallet.submitTx(signed);
}
