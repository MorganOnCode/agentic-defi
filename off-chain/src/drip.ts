import {
  applyParamsToScript,
  type BuiltTx,
  deserializeDatum,
  mConStr0,
  type PlutusScript,
  resolveScriptHash,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  claimParts,
  lockParts,
  registerWithdrawalScript,
  vestedQuantity,
  vestingScript,
  vestingScriptAddress,
  walletDepositParts,
  type VestingDatum,
} from "@contracts-library/meshjs";

import { bundledBlueprint, findValidator } from "./blueprint.js";
import { chainTime, type ChainInput, VAULT_TOKEN_NAME, type Vault, vaultDatum } from "./vault.js";

// The vesting drip (spec/agent-vault.md, "Vesting drip"): a treasury locks ADA
// in the ContractsLibrary's linear vesting with this vault's forwarder script
// as beneficiary, and anyone cranks the vested part into the vault. The
// forwarder only approves a claim whose released ADA all lands in the vault.
// ADA vaults only. Browser-safe, like vault.ts.

/** A vesting lock whose beneficiary is a vault's forwarder. */
export type DripLock = {
  utxo: UTxO;
  datum: VestingDatum;
  /** Lovelace still locked. */
  locked: bigint;
};

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

function credentialOf(json: PlutusJson | undefined): VestingDatum["beneficiary"] | null {
  const hash = json?.fields?.[0]?.bytes;
  if (hash === undefined) return null;
  return Number(json?.constructor) === 1 ? { kind: "script", hash } : { kind: "key", hash };
}

/** A vesting datum from its CBOR, or null when the bytes are not one. */
export function decodeVestingDatum(cbor: string): VestingDatum | null {
  try {
    const json = deserializeDatum<PlutusJson>(cbor);
    const [beneficiary, locker, vesting, start, end, recovery] = json.fields ?? [];
    const b = credentialOf(beneficiary);
    const l = credentialOf(locker);
    if (!b || !l || !vesting?.list || start?.int === undefined || end?.int === undefined || recovery?.int === undefined) {
      return null;
    }
    return {
      beneficiary: b,
      locker: l,
      vesting: vesting.list.map((a) => ({
        policyId: a.fields?.[0]?.bytes ?? "",
        assetName: a.fields?.[1]?.bytes ?? "",
        total: BigInt(a.fields?.[2]?.int ?? 0),
      })),
      startTime: Number(start.int),
      endTime: Number(end.int),
      recoveryTime: Number(recovery.int),
    };
  } catch {
    return null;
  }
}

/** Lovelace of a lock that has vested by `now` but is still locked. */
export function claimable(lock: DripLock, now: number): bigint {
  const ada = lock.datum.vesting.find((a) => a.policyId === "" && a.assetName === "");
  if (!ada || now <= lock.datum.startTime) return 0n;
  const remainder = ada.total - vestedQuantity(ada.total, lock.datum.startTime, lock.datum.endTime, now);
  return lock.locked > remainder ? lock.locked - remainder : 0n;
}

export class Drip {
  constructor(
    readonly input: ChainInput,
    readonly vault: Vault,
  ) {
    if (vault.deployment.budget.policyId !== "") throw new Error("The vesting drip feeds ADA vaults only");
  }

  /** The forwarder for this vault: Drip { vault, vault_token_name, vesting }. */
  get script(): PlutusScript {
    if (bundledBlueprint === null) {
      throw new Error("No blueprint bundled: build the on-chain component first (just build).");
    }
    const code = findValidator(bundledBlueprint, "drip_forwarder.withdraw");
    const vesting = vestingScript();
    const param = mConStr0([this.vault.walletHash, VAULT_TOKEN_NAME, resolveScriptHash(vesting.code, vesting.version)]);
    return { code: applyParamsToScript(code, [param], "Mesh"), version: "V3" };
  }

  get hash(): string {
    return resolveScriptHash(this.script.code, "V3");
  }

  private builder(): TxBuilder {
    return new TxBuilder({
      network: this.input.network,
      provider: this.input.provider,
      ...(this.input.evaluator ? { evaluator: this.input.evaluator } : {}),
    });
  }

  /** Register the forwarder's stake credential, once per vault, before its first crank. */
  async register(payer: TxWallet): Promise<BuiltTx> {
    return this.builder().build([registerWithdrawalScript(this.script)], { payer });
  }

  /**
   * Lock `lovelace` to vest linearly into the vault from `startTime` to
   * `endTime`. The locker (a key hash, usually the treasury's) may take back
   * what is left after `recoveryTime`, for example once the vault is closed.
   */
  async lock(payer: TxWallet, lovelace: bigint, startTime: number, endTime: number, recoveryTime: number, locker: string): Promise<BuiltTx> {
    const datum: VestingDatum = {
      beneficiary: { kind: "script", hash: this.hash },
      locker: { kind: "key", hash: locker },
      vesting: [{ policyId: "", assetName: "", total: lovelace }],
      startTime,
      endTime,
      recoveryTime,
    };
    return this.builder().build(lockParts({ datum, networkId: this.vault.networkId }), { payer });
  }

  /** The vesting locks naming this vault's forwarder. */
  async locks(): Promise<DripLock[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(vestingScriptAddress(this.vault.networkId));
    const hash = this.hash;
    const found: DripLock[] = [];
    for (const u of utxos) {
      const datum = u.output.plutusData ? decodeVestingDatum(u.output.plutusData) : null;
      if (datum?.beneficiary.kind !== "script" || datum.beneficiary.hash !== hash) continue;
      const locked = BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
      // As for the vault output: an inline datum makes the hash redundant, and
      // Yaci can report one Mesh then refuses to spend.
      found.push({ utxo: { ...u, output: { ...u.output, dataHash: undefined } }, datum, locked });
    }
    return found;
  }

  /**
   * Claim the vested part of the lock with the most to claim and deposit all
   * of it into the vault. Anyone may send it; `payer` pays the network fee.
   * `opts.deposit` overrides the amount deposited, to build attacks in tests.
   */
  async crank(payer: TxWallet, opts: { deposit?: bigint } = {}): Promise<{ built: BuiltTx; amount: bigint; lock: DripLock }> {
    const validFrom = await chainTime(this.input.provider);
    const ranked = (await this.locks())
      .map((lock) => ({ lock, amount: claimable(lock, validFrom) }))
      .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
    const best = ranked[0];
    if (!best || best.amount === 0n) throw new Error(`Nothing has vested yet for ${this.vault.deployment.name}`);
    const v = await this.vault.read();
    if (!v) throw new Error(`Vault ${this.vault.deployment.name} not found: a closed vault takes no drip`);
    const built = await this.builder().build(
      [
        ...claimParts({ vestingUtxo: best.lock.utxo, datum: best.lock.datum, validFrom, authorizer: { scriptCbor: this.script.code } }),
        ...walletDepositParts({
          script: this.vault.walletScript,
          walletUtxo: v.utxo,
          datum: vaultDatum(this.vault.deployment, this.vault.ctx, v.state),
          deposit: [{ unit: "lovelace", quantity: (opts.deposit ?? best.amount).toString() }],
        }),
      ],
      { payer },
    );
    return { built, amount: best.amount, lock: best.lock };
  }
}
