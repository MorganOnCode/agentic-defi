import { mConStr0, mConStr1, serializeData, type UTxO } from "@meshsdk/core";
import { vestingDatumToData, type VestingDatum } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { decodeVestingDatum, DRIP_MIN_CONTINUATION, dripLockOf, type DripLock, dripSummary, releasable } from "./drip.js";

// The drip's quote: what a crank actually releases (the continuation is padded
// up to the library's 1.5 ADA minimum), which public vesting outputs count as
// usable locks, and the figures the CLI and console show for several locks.

const FORWARDER = "f0".repeat(28);
const ADA = 1_000_000n;

const datum = (over: Partial<VestingDatum> = {}): VestingDatum => ({
  beneficiary: { kind: "script", hash: FORWARDER },
  locker: { kind: "key", hash: "0e".repeat(28) },
  vesting: [{ policyId: "", assetName: "", total: 10n * ADA }],
  startTime: 0,
  endTime: 100_000,
  recoveryTime: 200_000,
  ...over,
});

const utxo = (d: VestingDatum, amount: { unit: string; quantity: string }[], index = 0): UTxO => ({
  input: { txHash: "ab".repeat(32), outputIndex: index },
  output: { address: "addr_test1wvesting", amount, plutusData: serializeData(vestingDatumToData(d), "Mesh") },
});

const lovelace = (n: bigint) => [{ unit: "lovelace", quantity: n.toString() }];

const lockOf = (d: VestingDatum, locked: bigint, index = 0): DripLock => {
  const l = dripLockOf(utxo(d, lovelace(locked), index), FORWARDER);
  if (!l) throw new Error("fixture is not a usable lock");
  return l;
};

describe("releasable", () => {
  it("releases what has vested while the remainder is above the minimum", () => {
    // At 40% of the schedule 4 ADA has vested; 6 ADA stays locked.
    expect(releasable(lockOf(datum(), 10n * ADA), 40_000)).toBe(4n * ADA);
  });

  it("keeps the continuation at 1.5 ADA, so it releases less than has vested", () => {
    // At 90% 9 ADA has vested, but the 1 ADA remainder is padded to 1.5 ADA:
    // only 8.5 ADA leaves the lock, and a crank must deposit only that.
    expect(DRIP_MIN_CONTINUATION).toBe(1_500_000n);
    expect(releasable(lockOf(datum(), 10n * ADA), 90_000)).toBe(8_500_000n);
  });

  it("releases everything once fully vested, and nothing before the start", () => {
    expect(releasable(lockOf(datum(), 1_500_000n), 100_000)).toBe(1_500_000n);
    expect(releasable(lockOf(datum({ startTime: 50_000 }), 10n * ADA), 50_000)).toBe(0n);
  });

  it("releases nothing while the padded continuation still holds all that is locked", () => {
    // 8.5 ADA already claimed at 90%; at 95% the remainder (0.5 ADA) is still
    // padded to the 1.5 ADA left, so a crank would move nothing.
    expect(releasable(lockOf(datum(), 1_500_000n), 95_000)).toBe(0n);
  });
});

describe("dripLockOf", () => {
  it("skips public outputs the drip cannot claim", () => {
    const usd = "c0".repeat(28) + "555344";
    expect(dripLockOf(utxo(datum({ beneficiary: { kind: "script", hash: "aa".repeat(28) } }), lovelace(10n * ADA)), FORWARDER)).toBeNull();
    expect(dripLockOf(utxo(datum(), [...lovelace(10n * ADA), { unit: usd, quantity: "5" }]), FORWARDER)).toBeNull();
    expect(
      dripLockOf(
        utxo(datum({ vesting: [{ policyId: "", assetName: "", total: 10n * ADA }, { policyId: "c0".repeat(28), assetName: "555344", total: 5n }] }), lovelace(10n * ADA)),
        FORWARDER,
      ),
    ).toBeNull();
    expect(dripLockOf(utxo(datum({ endTime: 300_000 }), lovelace(10n * ADA)), FORWARDER)).toBeNull();
    expect(dripLockOf({ ...utxo(datum(), lovelace(10n * ADA)), output: { address: "addr_test1wvesting", amount: lovelace(10n * ADA), plutusData: "d87980" } }, FORWARDER)).toBeNull();
  });
});

describe("decodeVestingDatum", () => {
  // The library's layout: VestingDatum = Constr 0 [beneficiary, locker,
  // [Constr 0 [policy, name, total]], start, end, recovery], credentials
  // Constr 0 [key hash] or Constr 1 [script hash].
  const cred = (tag: 0 | 1, hash: string) => (tag === 0 ? mConStr0([hash]) : mConStr1([hash]));
  const encode = (over: { tag?: 0 | 1; asset?: unknown; times?: (number | bigint)[]; extra?: unknown[] } = {}) => {
    const fields = [
      cred(1, FORWARDER),
      cred(0, "0e".repeat(28)),
      [over.asset ?? mConStr0(["", "", 10_000_000])],
      ...(over.times ?? [0, 100_000, 200_000]),
      ...(over.extra ?? []),
    ];
    return serializeData((over.tag === 1 ? mConStr1 : mConStr0)(fields), "Mesh");
  };

  it("reads a datum in the library's layout", () => {
    expect(decodeVestingDatum(encode())).toEqual(datum());
  });

  it("refuses other constructors, field counts and undated times", () => {
    expect(decodeVestingDatum(encode({ tag: 1 }))).toBeNull();
    expect(decodeVestingDatum(encode({ extra: [0] }))).toBeNull();
    expect(decodeVestingDatum(encode({ asset: mConStr1(["", "", 10_000_000]) }))).toBeNull();
    expect(decodeVestingDatum(encode({ asset: mConStr0(["", "", 10_000_000, 0]) }))).toBeNull();
    // 8.64e15 ms is the last moment a JavaScript Date holds; one more cannot be shown.
    expect(decodeVestingDatum(encode({ times: [0, 100_000, 8_640_000_000_000_001n] }))).toBeNull();
    expect(decodeVestingDatum(encode({ times: [0, 100_000, 8_640_000_000_000_000n] }))?.recoveryTime).toBe(8_640_000_000_000_000);
  });
});

describe("dripSummary", () => {
  it("counts each active lock once and names what the next single crank moves", () => {
    const now = 60_000;
    // A: 10 ADA scheduled, 6 ADA left in it after a claim at 40%; at 60% 2 ADA more is ready.
    // B: 30 ADA over a longer schedule, all still held; at 60% of 0..200000, 9 ADA is ready.
    const a = lockOf(datum(), 6n * ADA, 0);
    const b = lockOf(datum({ vesting: [{ policyId: "", assetName: "", total: 30n * ADA }], endTime: 200_000, recoveryTime: 300_000 }), 30n * ADA, 1);
    expect(dripSummary([a, b], now)).toEqual({
      locks: 2,
      forwarded: "unknown",
      locked: 36n * ADA,
      ready: 11n * ADA,
      nextCrank: 9n * ADA,
      waiting: 25n * ADA,
      lastEnd: 200_000,
    });
  });
});
