import { type BuiltTx, core, networkConfig, output, TxBuilder, type TxWallet } from "@meshsdk/core";

import {
  budgetLeft,
  chainTime,
  lossLimit,
  periodEnd,
  type SpendQuote,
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
  async requestRefill(amount: bigint): Promise<RefillResult> {
    const { built, quote, validUntil } = await this.vault.prepareSpend(this.wallet, amount);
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
   * when the budget allows, and fail before submitting anything when even the
   * shortfall does not fit. A refill that needs the owner's co-sign is queued
   * through `onCosign` and returned; the payment waits for it.
   */
  async pay(to: string, amount: bigint, wait: (txHash: string) => Promise<void>): Promise<PayResult> {
    const reserve = this.opts.feeReserve ?? 2_000_000n;
    const ada = this.unit === "lovelace";
    const float = await this.floatHoldings();
    // What the float must hold in budget units, network-fee reserve included for ADA.
    const needed = amount + (ada ? reserve : 0n);
    let refill: RefillResult | undefined;
    if (float.budget < needed) {
      const shortfall = needed - float.budget;
      const target = this.opts.floatTarget !== undefined && this.opts.floatTarget > float.budget
        ? this.opts.floatTarget - float.budget
        : 0n;
      const now = await chainTime(this.vault.input.provider);
      const v = await this.vault.read();
      if (!v) throw new Error(`Vault ${this.vault.deployment.name} is closed or not created`);
      const left = budgetLeft(this.vault.deployment, v.state, now);
      let want = target > shortfall ? target : shortfall;
      let quote = await this.vault.quote(want);
      if (quote.outflow > left && want !== shortfall) {
        want = shortfall;
        quote = await this.vault.quote(want);
      }
      if (quote.outflow > left) {
        throw new Error(
          `The budget left this period (${left} ${this.unit}) does not cover a refill of ${want} plus its fee (${quote.feeFromVault})`,
        );
      }
      if (!ada && float.lovelace < reserve + quote.floatLovelace) {
        throw new Error(
          `The float needs ${reserve + quote.floatLovelace} lovelace for the network fee and the fee output; it holds ${float.lovelace}`,
        );
      }
      refill = await this.requestRefill(want);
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

/**
 * Check a pending refill against the transaction the owner is asked to sign:
 * its hash, that it spends this vault's current output and nothing else of
 * the vault's, that the vault loses exactly the advertised amount plus fee of
 * the budget asset, that every output goes to the recipient, the float, the
 * treasury or back to the vault, that it mints nothing and moves no stake,
 * that it names the owner as a signer, and that it is valid only until the
 * advertised time, which has not passed. Returns the problems found; an empty
 * list means the transaction is the refill it claims to be.
 */
export async function verifyPending(vault: Vault, pending: PendingCosign, now: number): Promise<string[]> {
  const problems: string[] = [];
  const tx = core.deserializeTx(pending.partialTx);
  const body = (tx.body() as CoreTxBody).toCore();
  const d = vault.deployment;
  const unit = unitOf(d.budget);

  if (tx.getId() !== pending.txHash || pending.id !== pending.txHash) problems.push("the transaction hash does not match the request");
  if (pending.vault !== d.name) problems.push(`the request names vault ${pending.vault}, not ${d.name}`);
  if (pending.unit !== unit) problems.push("the request's budget unit is not this vault's");
  if (now >= pending.validUntil) problems.push("the request has expired");

  const v = await vault.read();
  if (!v) {
    problems.push("the vault is closed or not created");
    return problems;
  }
  const spendsVault = body.inputs.some((i) => i.txId === v.utxo.input.txHash && i.index === v.utxo.input.outputIndex);
  if (!spendsVault) problems.push("it does not spend the vault's current output");

  const fee = (await vault.protocol.read()).current;
  const allowed = new Set([pending.to, d.float, fee.treasury, vault.address]);
  for (const out of body.outputs) {
    if (!allowed.has(out.address)) problems.push(`it pays ${out.address}, which the request does not name`);
  }
  const vaultOut = body.outputs.filter((o) => o.address === vault.address);
  const vaultIn = BigInt(v.utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
  const left = vaultOut.reduce((s, o) => s + quantityIn(o.value, unit), 0n);
  const expected = BigInt(pending.amount) + BigInt(pending.fee);
  if (vaultIn - left !== expected) problems.push(`the vault loses ${vaultIn - left} ${unit}, not the ${expected} requested`);
  const paid = body.outputs.filter((o) => o.address === pending.to).reduce((s, o) => s + quantityIn(o.value, unit), 0n);
  if (paid < BigInt(pending.amount)) problems.push(`it pays ${paid} ${unit} to the recipient, not ${pending.amount}`);
  if (!body.outputs.some((o) => o.address === fee.treasury)) problems.push("it has no fee output to the treasury");

  if (body.mint && body.mint.size > 0) problems.push("it mints or burns tokens");
  if (body.certificates && body.certificates.length > 0) problems.push("it carries certificates");
  if ((body.withdrawals ?? []).some((w) => w.quantity !== 0n)) problems.push("it withdraws rewards");
  if (!(body.requiredExtraSignatures ?? []).includes(d.owner as never)) problems.push("it does not ask for the owner's signature");

  const until = body.validityInterval?.invalidHereafter;
  const slotConfig = networkConfig(vault.input.network).slotConfig;
  if (until === undefined) problems.push("it has no end of validity");
  else {
    const untilMs = slotConfig.zeroTime + (Number(until) - slotConfig.zeroSlot) * slotConfig.slotLength;
    if (untilMs > pending.validUntil) problems.push("it stays valid longer than the request says");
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
