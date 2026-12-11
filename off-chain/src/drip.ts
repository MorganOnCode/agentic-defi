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
  requiredRemainder,
  vestingScript,
  vestingScriptAddress,
  walletDepositParts,
  type VestingDatum,
} from "@contracts-library/meshjs";

import { bundledBlueprint, findValidator } from "./blueprint.js";
import { readAddressUTxOs } from "./providers.js";
import { chainTime, type ChainInput, VAULT_TOKEN_NAME, type Vault, vaultDatum } from "./vault.js";

// The vesting drip (spec/agent-vault.md, "Vesting drip"): a treasury locks ADA
// in the ContractsLibrary's linear vesting with this vault's forwarder script
// as beneficiary, and anyone cranks the vested part into the vault. The
// forwarder only approves a claim whose released ADA all lands in the vault.
// ADA vaults only. Browser-safe, like vault.ts.

/**
 * The least ADA a partial claim leaves in the lock's continuation: the
 * library's default, passed to it explicitly so the quote below uses the same
 * number. A remainder below it is padded up to it, which releases less.
 */
export const DRIP_MIN_CONTINUATION = 1_500_000n;

/** A vesting lock whose beneficiary is a vault's forwarder, in the one shape the drip supports. */
export type DripLock = {
  utxo: UTxO;
  datum: VestingDatum;
  /** Lovelace scheduled in all. */
  total: bigint;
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

/** Constr `tag` with exactly `arity` fields, or null. */
function constr(json: PlutusJson | undefined, tag: number, arity: number): PlutusJson[] | null {
  const fields = json?.fields;
  if (json?.constructor === undefined || Number(json.constructor) !== tag || !fields || fields.length !== arity) return null;
  return fields;
}

function credentialOf(json: PlutusJson | undefined): VestingDatum["beneficiary"] | null {
  const tag = json?.constructor === undefined ? null : Number(json.constructor);
  if (tag !== 0 && tag !== 1) return null;
  const hash = constr(json, tag, 1)?.[0]?.bytes;
  if (hash === undefined || !/^[0-9a-f]{56}$/.test(hash)) return null;
  return tag === 1 ? { kind: "script", hash } : { kind: "key", hash };
}

/** The most a Date holds, in ms either side of the epoch. */
const MAX_DATE_MS = 8_640_000_000_000_000n;

/** A POSIX ms time as a number, or null when JavaScript cannot represent it as a date. */
function timeOf(json: PlutusJson | undefined): number | null {
  if (json?.int === undefined) return null;
  const t = BigInt(json.int);
  return t < -MAX_DATE_MS || t > MAX_DATE_MS ? null : Number(t);
}

/**
 * A vesting datum from its CBOR, or null when the bytes are not one in the
 * library's exact layout (constructors and field counts as in its datum.js)
 * with dates JavaScript can represent.
 */
export function decodeVestingDatum(cbor: string): VestingDatum | null {
  try {
    const fields = constr(deserializeDatum<PlutusJson>(cbor), 0, 6);
    if (!fields) return null;
    const [beneficiary, locker, vesting, start, end, recovery] = fields;
    const b = credentialOf(beneficiary);
    const l = credentialOf(locker);
    const [startTime, endTime, recoveryTime] = [timeOf(start), timeOf(end), timeOf(recovery)];
    if (!b || !l || !vesting?.list || startTime === null || endTime === null || recoveryTime === null) return null;
    const assets: VestingDatum["vesting"] = [];
    for (const a of vesting.list) {
      const [policy, name, total] = constr(a, 0, 3) ?? [];
      if (policy?.bytes === undefined || name?.bytes === undefined || total?.int === undefined) return null;
      assets.push({ policyId: policy.bytes, assetName: name.bytes, total: BigInt(total.int) });
    }
    return { beneficiary: b, locker: l, vesting: assets, startTime, endTime, recoveryTime };
  } catch {
    return null;
  }
}

/**
 * The lock `u` as the drip supports it, or null: an inline vesting datum
 * naming `forwarder`, one ADA entry and nothing else scheduled, a valid
 * schedule, and only ADA held. Anyone can send an output to the public
 * vesting address, so an entry that fails any of these is skipped rather than
 * allowed to block a usable lock or distort the totals.
 */
export function dripLockOf(u: UTxO, forwarder: string): DripLock | null {
  const datum = u.output.plutusData ? decodeVestingDatum(u.output.plutusData) : null;
  if (datum?.beneficiary.kind !== "script" || datum.beneficiary.hash !== forwarder) return null;
  const [ada, ...rest] = datum.vesting;
  if (!ada || rest.length > 0 || ada.policyId !== "" || ada.assetName !== "" || ada.total <= 0n) return null;
  if (!(datum.startTime < datum.endTime && datum.endTime < datum.recoveryTime)) return null;
  if (u.output.amount.some((a) => a.unit !== "lovelace")) return null;
  const locked = BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  if (locked <= 0n) return null;
  // As for the vault output: an inline datum makes the hash redundant, and
  // Yaci can report one Mesh then refuses to spend.
  return { utxo: { ...u, output: { ...u.output, dataHash: undefined } }, datum, total: ada.total, locked };
}

/**
 * Lovelace a claim of `lock` at `now` actually releases: what is locked less
 * what the claim's continuation keeps, the scheduled remainder padded up to
 * DRIP_MIN_CONTINUATION, or nothing once fully vested.
 */
export function releasable(lock: DripLock, now: number): bigint {
  if (now <= lock.datum.startTime) return 0n;
  const remainder = requiredRemainder(lock.datum, now).find((a) => a.policyId === "" && a.assetName === "")?.total ?? 0n;
  const kept = remainder > 0n ? (remainder < DRIP_MIN_CONTINUATION ? DRIP_MIN_CONTINUATION : remainder) : 0n;
  return lock.locked > kept ? lock.locked - kept : 0n;
}

/**
 * The figures of a vault's active locks at `now`, as the CLI and the console
 * show them, all read from the locks' current balances.
 */
export type DripSummary = {
  locks: number;
  /**
   * What the drip has forwarded into the vault so far. Current locks cannot
   * tell: a datum says what was scheduled, not what was deposited (a lock can
   * start short, and a split repeats the schedule on each part), and a fully
   * claimed lock leaves no output. So it is "unknown" here.
   */
  forwarded: bigint | "unknown";
  /** Lovelace in the active locks now. */
  locked: bigint;
  /** Vested and releasable now, over all active locks. */
  ready: bigint;
  /** What one crank moves now: the most any one lock releases (a crank claims one lock). */
  nextCrank: bigint;
  /** Locked and not releasable yet. */
  waiting: bigint;
  /** The last active lock's end. */
  lastEnd: number;
};

export function dripSummary(locks: DripLock[], now: number): DripSummary {
  let locked = 0n;
  let ready = 0n;
  let nextCrank = 0n;
  let lastEnd = 0;
  for (const l of locks) {
    const r = releasable(l, now);
    locked += l.locked;
    ready += r;
    if (r > nextCrank) nextCrank = r;
    if (l.datum.endTime > lastEnd) lastEnd = l.datum.endTime;
  }
  return { locks: locks.length, forwarded: "unknown", locked, ready, nextCrank, waiting: locked - ready, lastEnd };
}

/** Every UTxO at the public vesting address: read once and shared by every vault's drip. */
export async function vestingUtxos(input: ChainInput, networkId: 0 | 1): Promise<UTxO[]> {
  return readAddressUTxOs(input.provider, vestingScriptAddress(networkId));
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
   * what is left after `recoveryTime`. Refused for a closed vault: no crank
   * could move the lock's ADA until that recovery time.
   */
  async lock(payer: TxWallet, lovelace: bigint, startTime: number, endTime: number, recoveryTime: number, locker: string): Promise<BuiltTx> {
    // A guard on creating a lock only: below the minimum, lockParts pads the
    // output up to it, so the treasury would commit more than it asked for.
    // dripLockOf still reads an existing lock with a smaller positive
    // schedule. The times must be ones dripLockOf accepts, or the lock would
    // hold ADA the client never shows or cranks.
    if (lovelace < DRIP_MIN_CONTINUATION) {
      throw new Error(`A drip lock must schedule at least ${DRIP_MIN_CONTINUATION} lovelace (1.5 ADA), the least a lock output holds`);
    }
    const dated = [startTime, endTime, recoveryTime].every((t) => Number.isInteger(t) && Math.abs(t) <= Number(MAX_DATE_MS));
    if (!dated || !(startTime < endTime && endTime < recoveryTime)) {
      throw new Error("A drip lock needs dated times with start < end < recovery");
    }
    if (!(await this.vault.read())) {
      throw new Error(`Vault ${this.vault.deployment.name} is closed: a drip lock could not reach it`);
    }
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

  /** The supported vesting locks naming this vault's forwarder; pass `utxos` to reuse one read of the vesting address. */
  async locks(utxos?: UTxO[]): Promise<DripLock[]> {
    const all = utxos ?? (await vestingUtxos(this.input, this.vault.networkId));
    const hash = this.hash;
    return all.map((u) => dripLockOf(u, hash)).filter((l): l is DripLock => l !== null);
  }

  /**
   * Claim the lock that releases the most now and deposit exactly what it
   * releases into the vault, so the sender pays only the network fee. Anyone
   * may send it. `opts.deposit` overrides the amount, to build attacks in tests.
   */
  async crank(payer: TxWallet, opts: { deposit?: bigint } = {}): Promise<{ built: BuiltTx; amount: bigint; lock: DripLock }> {
    const validFrom = await chainTime(this.input.provider);
    let best: { lock: DripLock; amount: bigint } | undefined;
    for (const lock of await this.locks()) {
      const amount = releasable(lock, validFrom);
      if (amount > (best?.amount ?? 0n)) best = { lock, amount };
    }
    if (!best) throw new Error(`Nothing is releasable yet for ${this.vault.deployment.name}`);
    const v = await this.vault.read();
    if (!v) throw new Error(`Vault ${this.vault.deployment.name} not found: a closed vault takes no drip`);
    const built = await this.builder().build(
      [
        ...claimParts({
          vestingUtxo: best.lock.utxo,
          datum: best.lock.datum,
          validFrom,
          authorizer: { scriptCbor: this.script.code },
          minUtxoLovelace: DRIP_MIN_CONTINUATION,
        }),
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
