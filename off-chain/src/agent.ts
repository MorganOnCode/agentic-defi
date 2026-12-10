import { type BuiltTx, output, TxBuilder, type TxWallet } from "@meshsdk/core";

import {
  budgetLeft,
  chainTime,
  feeOwed,
  lossLimit,
  MIN_FEE_OUTPUT_LOVELACE,
  periodEnd,
  SPEND_TTL_MS,
  unitOf,
  type Vault,
} from "./vault.js";

// The agent's side of a vault: what it may still spend, refilling its float,
// and paying sellers from the float. Browser-safe. The agent holds one key: it
// signs vault spends and owns the float address.

/** A refill above the co-sign amount, signed by the agent, waiting for the owner. */
export type PendingCosign = {
  id: string;
  vault: string;
  amount: string;
  to: string;
  txHash: string;
  /** The transaction with the agent's signature, CBOR hex. */
  partialTx: string;
  /** POSIX ms after which the transaction can no longer be included. */
  validUntil: number;
  createdAt: number;
};

export type AgentStatus = {
  vault: string;
  /** Budget asset left in the current period. */
  budgetLeft: bigint;
  spentThisPeriod: bigint;
  periodEndsAt: number;
  expiresAt: number;
  /** Budget asset in the vault. */
  vaultBalance: bigint;
  /** Budget asset in the agent's float. */
  float: bigint;
  /** The most a stolen agent key could still take, float included. */
  lossLimit: bigint;
  frozen: boolean;
};

export type RefillResult =
  | { status: "submitted"; txHash: string; amount: bigint; fee: bigint }
  | { status: "needs-cosign"; pending: PendingCosign };

export class AgentClient {
  constructor(
    readonly vault: Vault,
    readonly wallet: TxWallet,
    readonly opts: {
      /** Where refills that need the owner's co-sign are handed over. */
      onCosign?: (p: PendingCosign) => Promise<void>;
      /** Float the agent tops up to when it refills by itself. */
      floatTarget?: bigint;
      /** Lovelace kept back in the float for network fees. */
      feeReserve?: bigint;
    } = {},
  ) {}

  private get unit(): string {
    return unitOf(this.vault.deployment.budget);
  }

  async floatBalance(): Promise<bigint> {
    const utxos = await this.vault.input.provider.fetchAddressUTxOs(this.vault.deployment.float);
    return utxos
      .flatMap((u) => u.output.amount)
      .filter((a) => a.unit === this.unit)
      .reduce((s, a) => s + BigInt(a.quantity), 0n);
  }

  async status(): Promise<AgentStatus> {
    const now = await chainTime(this.vault.input.provider);
    const v = await this.vault.read();
    if (!v) throw new Error(`Vault ${this.vault.deployment.name} is closed or not created`);
    const float = await this.floatBalance();
    const left = budgetLeft(this.vault.deployment, v.state, now);
    const period = periodEnd(now, this.vault.deployment.interval);
    const fleet = await this.vault.fleet.read();
    return {
      vault: this.vault.deployment.name,
      budgetLeft: left,
      spentThisPeriod: this.vault.deployment.maxSpend - left,
      periodEndsAt: period,
      expiresAt: this.vault.deployment.expiresAt,
      vaultBalance: v.balance,
      float,
      lossLimit: lossLimit(this.vault.deployment, v.state, now, float),
      frozen: fleet.frozen,
    };
  }

  /**
   * Total that leaves the vault for a refill of `amount`: the amount plus the
   * protocol fee, which counts against the budget.
   */
  async refillCost(amount: bigint): Promise<bigint> {
    const fee = (await this.vault.protocol.read()).current;
    const owed = feeOwed(amount, fee, this.vault.deployment.budget);
    if (this.vault.deployment.budget.policyId === "") {
      return amount + (owed.lovelace > MIN_FEE_OUTPUT_LOVELACE ? owed.lovelace : MIN_FEE_OUTPUT_LOVELACE);
    }
    return amount + owed.token;
  }

  /**
   * Refill the float from the vault. At or below the co-sign amount it is
   * signed and submitted at once; above it, the agent signs and hands the
   * transaction to `onCosign` for the owner.
   */
  async requestRefill(amount: bigint): Promise<RefillResult> {
    const built = await this.vault.spend(this.wallet, amount);
    const leaving = await this.refillCost(amount);
    if (leaving > this.vault.deployment.cosignAbove) {
      await built.sign();
      const pending: PendingCosign = {
        id: `${this.vault.deployment.name}-${built.txHash.slice(0, 12)}`,
        vault: this.vault.deployment.name,
        amount: amount.toString(),
        to: this.vault.deployment.float,
        txHash: built.txHash,
        partialTx: built.partialTx,
        validUntil: Math.min(Date.now() + SPEND_TTL_MS, this.vault.deployment.expiresAt),
        createdAt: Date.now(),
      };
      if (this.opts.onCosign) await this.opts.onCosign(pending);
      return { status: "needs-cosign", pending };
    }
    await built.sign();
    await built.submit();
    return { status: "submitted", txHash: built.txHash, amount, fee: built.fee };
  }

  /**
   * Pay a seller from the float. When the float is short, refill it first
   * (up to `floatTarget`, within the budget left) and wait for the refill.
   */
  async pay(
    to: string,
    amount: bigint,
    wait: (txHash: string) => Promise<void>,
  ): Promise<{ txHash: string; refill?: RefillResult }> {
    const reserve = this.opts.feeReserve ?? 2_000_000n;
    let refill: RefillResult | undefined;
    const float = await this.floatBalance();
    if (float < amount + reserve) {
      const target = this.opts.floatTarget ?? amount + reserve;
      const now = await chainTime(this.vault.input.provider);
      const v = await this.vault.read();
      if (!v) throw new Error("Vault not found");
      const left = budgetLeft(this.vault.deployment, v.state, now);
      let want = target - float > amount + reserve - float ? target - float : amount + reserve - float;
      // Leave room in the budget for the fee that rides with the refill.
      while (want > 0n && (await this.refillCost(want)) > left) want = (want * 9n) / 10n;
      if (want <= 0n) throw new Error("Budget exhausted for this period");
      refill = await this.requestRefill(want);
      if (refill.status === "needs-cosign") {
        throw new Error(`Refill ${refill.pending.id} needs the owner's co-sign before this payment`);
      }
      await wait(refill.txHash);
    }
    const built: BuiltTx = await new TxBuilder({
      network: this.vault.input.network,
      provider: this.vault.input.provider,
    }).build([output({ address: to, value: [{ unit: this.unit, quantity: amount.toString() }] })], {
      payer: this.wallet,
    });
    await built.sign();
    await built.submit();
    return { txHash: built.txHash, refill };
  }
}

/**
 * The owner's side of a pending refill: add the owner's signature and submit.
 * Works with any wallet whose `signTx(tx, partial)` returns the full
 * transaction (Mesh's MeshWallet and BrowserWallet).
 */
export async function cosignAndSubmit(
  ownerWallet: { signTx(tx: string, partial?: boolean): Promise<string>; submitTx(tx: string): Promise<string> },
  pending: PendingCosign,
): Promise<string> {
  const signed = await ownerWallet.signTx(pending.partialTx, true);
  return ownerWallet.submitTx(signed);
}
