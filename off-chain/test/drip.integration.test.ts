// End-to-end test of the vesting drip (spec/agent-vault.md, "Vesting drip")
// on a local Yaci devnet. The owner locks ADA to vest into a vault and a third
// party cranks it. The test checks: a partial claim whose continuation is
// padded to the 1.5 ADA minimum moves exactly what leaves the lock and costs
// the cranker only the network fee; with several locks a crank moves the one
// that releases the most, as the summary says; two fully vested locks under
// different terms claimed in one transaction feed the vault both releases; the
// node refuses a
// crank that diverts part of the release, one that relocks it under the
// cranker's own terms, one where the cranker's own lock, claimed alongside,
// keeps back what another lock released, and a claim that leaves the vault
// out; and the last cranks empty every lock into the vault. A lock below the
// 1.5 ADA a lock output holds is refused before anything is built. Runs only when a devnet is up (INDEXER_URL) and the
// blueprint is bundled; `just test` starts it.

import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, type MeshWallet, output, TxBuilder, YaciProvider } from "@meshsdk/core";
import { claimParts, vestingDatumToData, walletDepositParts } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../src/blueprint.js";
import { DRIP_MIN_CONTINUATION, Drip, type DripLock, dripSummary, releasable } from "../src/drip.js";
import {
  ADA_BUDGET,
  chainTime,
  type ChainInput,
  feeConfigToData,
  fleetConfigData,
  launchSettingsInstance,
  planVault,
  Vault,
  type VaultContext,
  vaultDatum,
} from "../src/vault.js";
import { devnetNetwork, fundedAccount, LetThroughEvaluator, nodeReason, poll, submit, wait } from "./devnet.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const ADA = 1_000_000n;
const DAY = 86_400_000;
const SCRIPT_FAILURE = /ValidationTagMismatch|PlutusFailure/;

const sumLovelace = (utxos: { output: { amount: { unit: string; quantity: string }[] } }[]) =>
  utxos
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === "lovelace")
    .reduce((s, a) => s + BigInt(a.quantity), 0n);

(canRun ? describe : describe.skip)("vesting drip on a Yaci devnet", () => {
  it(
    "feeds the vault exactly what each claim releases and refuses cranks that divert it",
    async () => {
      const provider = new YaciProvider(indexerUrl, adminUrl);
      const network = await devnetNetwork(provider, indexerUrl, adminUrl);
      const input: ChainInput = { provider, network, proposeTtlMs: 20_000, spendTtlMs: 20_000 };
      const attackEvaluator = new LetThroughEvaluator(new TxBuilder({ network, provider }).evaluator!);
      const attackInput: ChainInput = { ...input, evaluator: attackEvaluator };

      const protocolKey = await fundedAccount(provider, ["10", "100"]);
      const treasury = await fundedAccount(provider, ["5"]);
      const owner = await fundedAccount(provider, ["10", "500"]);
      const agent = await fundedAccount(provider, ["10"]);
      // Someone with no part in the vault: anyone may crank.
      const cranker = await fundedAccount(provider, ["20"]);

      const feeLaunch = await launchSettingsInstance({
        ...input,
        wallet: protocolKey.wallet,
        current: feeConfigToData({ treasury: treasury.address, rateBps: 50, floor: ADA, tokenFloors: [] }),
        applyDelay: 5_000,
      });
      await submit(provider, feeLaunch.built);
      const fleetLaunch = await launchSettingsInstance({
        ...input,
        wallet: owner.wallet,
        current: fleetConfigData([agent.keyHash]),
        applyDelay: 0,
      });
      await submit(provider, fleetLaunch.built);
      const ctx: VaultContext = { fleet: fleetLaunch.deployment, protocol: feeLaunch.deployment };

      const now = await chainTime(provider);
      const deployment = await planVault(
        { ...input, ownerWallet: owner.wallet },
        {
          name: "drip-vault",
          agent: agent.keyHash,
          float: agent.address,
          expiresAt: now + 7 * DAY,
          budget: ADA_BUDGET,
          interval: DAY,
          maxSpend: 50n * ADA,
          cosignAbove: 20n * ADA,
          sellers: [],
          treasury: treasury.address,
          maxTxFee: 3n * ADA,
        },
      );
      const vault = new Vault(input, deployment, ctx);
      await submit(provider, await vault.create(owner.wallet, [{ unit: "lovelace", quantity: (100n * ADA).toString() }]));
      const vaultStart = (await vault.read())!.lovelace;

      const drip = new Drip(input, vault);
      await submit(provider, await drip.register(owner.wallet));

      // A crank by the third party: the vault gains exactly what leaves the
      // lock, and the cranker's ADA falls by exactly the network fee.
      const honestCrank = async (label: string) => {
        const vaultBefore = (await vault.read())!.lovelace;
        const crankerBefore = sumLovelace(await provider.fetchAddressUTxOs(cranker.address));
        const r = await drip.crank(cranker.wallet);
        await submit(provider, r.built);
        expect((await vault.read())!.lovelace - vaultBefore, `${label}: vault gain`).toBe(r.amount);
        expect(sumLovelace(await provider.fetchAddressUTxOs(cranker.address)), `${label}: cranker pays the network fee only`).toBe(
          crankerBefore - BigInt(r.built.fee),
        );
        const left = (await drip.locks()).find((x) => x.utxo.input.txHash === r.built.txHash);
        expect(r.lock.locked - (left?.locked ?? 0n), `${label}: what left the lock`).toBe(r.amount);
        return { ...r, left };
      };

      // Lock B: 3 ADA over one minute. From about 40 s the scheduled remainder
      // (at most 1 ADA) is below the 1.5 ADA a continuation keeps, so the
      // claim releases 1.5 ADA, less than has vested.
      const bStart = await chainTime(provider);
      const bEnd = bStart + 60_000;
      const lockB = async (): Promise<DripLock | undefined> => (await drip.locks()).find((x) => x.datum.endTime === bEnd);
      await submit(provider, await drip.lock(owner.wallet, 3n * ADA, bStart, bStart + 60_000, bStart + 60_000 + DAY, deployment.owner));
      await poll(() => chainTime(provider), (t) => t >= bStart + 40_000, 120, 1_000);
      const partial = await honestCrank("partial claim at the minimum");
      expect(partial.amount).toBe(3n * ADA - DRIP_MIN_CONTINUATION);
      expect(partial.left?.locked).toBe(DRIP_MIN_CONTINUATION);

      // Lock A: 30 ADA over two minutes, beside what is left of B.
      const aStart = await chainTime(provider);
      const aEnd = aStart + 120_000;
      const aLock = await drip.lock(owner.wallet, 30n * ADA, aStart, aEnd, aEnd + DAY, deployment.owner);
      await submit(provider, aLock);
      const lockA = async (): Promise<DripLock> => {
        const l = (await drip.locks()).find((x) => x.datum.endTime === aEnd);
        if (!l) throw new Error("lock A is not active");
        return l;
      };
      expect((await lockA()).locked).toBe(30n * ADA);

      // Lock C: the cranker's own 2 ADA for the vault, with the cranker as
      // locker, fully vested after 20 s.
      // 1 ADA would be padded to the 1.5 ADA a lock output holds; refused.
      await expect(drip.lock(cranker.wallet, ADA, aStart, aStart + 20_000, aStart + DAY, cranker.keyHash)).rejects.toThrow(/at least 1500000 lovelace/);
      const cStart = await chainTime(provider);
      const cEnd = cStart + 20_000;
      await submit(provider, await drip.lock(cranker.wallet, 2n * ADA, cStart, cEnd, cEnd + DAY, cranker.keyHash));
      const lockC = async (): Promise<DripLock | undefined> => (await drip.locks()).find((x) => x.datum.endTime === cEnd);
      await wait(40_000);

      // A claim of lock `a` together with lock C, built by hand: a's parts in
      // full, then only C's spend (C is fully vested, so it needs no
      // continuation, and the withdrawal and validity are a's).
      const claimBoth = (at: number, a: DripLock, c: DripLock) => [
        ...claimParts({ vestingUtxo: a.utxo, datum: a.datum, validFrom: at, authorizer: { scriptCbor: drip.script.code }, minUtxoLovelace: DRIP_MIN_CONTINUATION }),
        claimParts({ vestingUtxo: c.utxo, datum: c.datum, validFrom: at, authorizer: { scriptCbor: drip.script.code } })[0]!,
      ];

      // Attacks against lock A: each is refused by the node for a failing
      // script and leaves the lock and the vault where they were.
      const attackDrip = new Drip(attackInput, new Vault(attackInput, deployment, ctx));
      const attackBuilder = () => new TxBuilder({ network, provider, evaluator: attackEvaluator });
      const refused = async (name: string, build: () => Promise<BuiltTx>, signer: MeshWallet) => {
        const lockBefore = (await lockA()).utxo.input;
        const vaultBefore = (await vault.read())!.utxo.input;
        attackEvaluator.failed = false;
        const built = await build();
        expect(attackEvaluator.failed, `${name}: the local evaluation must fail a script`).toBe(true);
        await built.sign({ signers: signer });
        let error: unknown;
        try {
          await built.submit();
        } catch (err) {
          error = err;
        }
        expect(error, `${name} must be refused by the node`).toBeDefined();
        expect(nodeReason(error), `${name}: refused for a failing script`).toMatch(SCRIPT_FAILURE);
        expect((await lockA()).utxo.input, `${name}: lock unchanged`).toEqual(lockBefore);
        expect((await vault.read())!.utxo.input, `${name}: vault unchanged`).toEqual(vaultBefore);
      };

      // Diverting 1 ADA of the release: the vault would gain 1 ADA less than
      // the lock gives up, the cranker the rest. (B's 1.5 ADA is less than A's
      // release, so the crank targets A.)
      await refused(
        "a crank that diverts 1 ADA",
        async () => {
          const owed = releasable(await lockA(), await chainTime(provider));
          return (await attackDrip.crank(cranker.wallet, { deposit: owed - ADA })).built;
        },
        cranker.wallet,
      );

      // Relocking the release under the cranker's own terms: the scheduled
      // continuation stays, the rest goes to a new lock naming the forwarder
      // with the cranker as locker, and the vault gains only 1 ADA.
      await refused(
        "a crank that relocks the release under the cranker's terms",
        async () => {
          const at = await chainTime(provider);
          const current = await lockA();
          const owed = releasable(current, at);
          const v = (await vault.read())!;
          return attackBuilder().build(
            [
              ...claimParts({
                vestingUtxo: current.utxo,
                datum: current.datum,
                validFrom: at,
                authorizer: { scriptCbor: drip.script.code },
                minUtxoLovelace: DRIP_MIN_CONTINUATION,
              }),
              output({
                address: current.utxo.output.address,
                value: [{ unit: "lovelace", quantity: owed.toString() }],
                datum: { type: "inline", data: vestingDatumToData({ ...current.datum, locker: { kind: "key", hash: cranker.keyHash } }) },
              }),
              ...walletDepositParts({
                script: vault.walletScript,
                walletUtxo: v.utxo,
                datum: vaultDatum(deployment, ctx, v.state),
                deposit: [{ unit: "lovelace", quantity: ADA.toString() }],
              }),
            ],
            { payer: cranker.wallet },
          );
        },
        cranker.wallet,
      );

      // Claiming A and the cranker's own lock C together, where C's terms keep
      // back A's release: C is paid out to a new output under its own terms
      // holding its 2 ADA plus all A releases, and the vault gains 1 ADA.
      // Netted over both locks nothing is released; per terms, A releases it
      // all and C keeps back only more than it had.
      const cBefore = (await lockC())!.utxo.input;
      await refused(
        "a claim where the cranker's own lock keeps back another lock's release",
        async () => {
          const at = await chainTime(provider);
          const a = await lockA();
          const c = (await lockC())!;
          const owed = releasable(a, at);
          const v = (await vault.read())!;
          return attackBuilder().build(
            [
              ...claimBoth(at, a, c),
              output({
                address: c.utxo.output.address,
                value: [{ unit: "lovelace", quantity: (c.locked + owed).toString() }],
                datum: { type: "inline", data: vestingDatumToData(c.datum) },
              }),
              ...walletDepositParts({
                script: vault.walletScript,
                walletUtxo: v.utxo,
                datum: vaultDatum(deployment, ctx, v.state),
                deposit: [{ unit: "lovelace", quantity: ADA.toString() }],
              }),
            ],
            { payer: cranker.wallet },
          );
        },
        cranker.wallet,
      );
      expect((await lockC())?.utxo.input, "lock C unchanged").toEqual(cBefore);

      // Claiming with no vault in the transaction at all.
      await refused(
        "a claim that leaves the vault out",
        async () => {
          const current = await lockA();
          return attackBuilder().build(
            claimParts({
              vestingUtxo: current.utxo,
              datum: current.datum,
              validFrom: await chainTime(provider),
              authorizer: { scriptCbor: drip.script.code },
            }),
            { payer: cranker.wallet },
          );
        },
        cranker.wallet,
      );

      // Three active locks: A releases more than B's 1.5 ADA or C's 2 ADA,
      // so the crank moves A, which the summary named as the next move.
      const summary = dripSummary(await drip.locks(), await chainTime(provider));
      expect(summary.locks).toBe(3);
      expect(summary.nextCrank > 2n * ADA).toBe(true);
      const first = await honestCrank("crank with three locks");
      expect(first.lock.datum.endTime).toBe(aEnd);
      expect(first.amount >= summary.nextCrank).toBe(true);

      // B and C, both fully vested and under different terms (B's locker is
      // the owner, C's the cranker), claimed honestly in one transaction: the
      // vault gains both, the cranker pays only the network fee, and both
      // locks are gone. Being fully vested, neither depends on timing.
      {
        const at = await chainTime(provider);
        const b = (await lockB())!;
        const c = (await lockC())!;
        expect(b.locked, "B holds its 1.5 ADA continuation").toBe(DRIP_MIN_CONTINUATION);
        const owed = b.locked + c.locked;
        const v = (await vault.read())!;
        const crankerBefore = sumLovelace(await provider.fetchAddressUTxOs(cranker.address));
        const built = await new TxBuilder({ network, provider }).build(
          [
            ...claimBoth(at, b, c),
            ...walletDepositParts({
              script: vault.walletScript,
              walletUtxo: v.utxo,
              datum: vaultDatum(deployment, ctx, v.state),
              deposit: [{ unit: "lovelace", quantity: owed.toString() }],
            }),
          ],
          { payer: cranker.wallet },
        );
        await submit(provider, built);
        expect((await vault.read())!.lovelace - v.lovelace, "two locks together: vault gain").toBe(owed);
        expect(sumLovelace(await provider.fetchAddressUTxOs(cranker.address)), "two locks together: cranker pays the fee only").toBe(
          crankerBefore - BigInt(built.fee),
        );
        expect(await lockB(), "lock B fully claimed").toBeUndefined();
        expect(await lockC(), "lock C fully claimed").toBeUndefined();
      }

      // After A's end, every lock is empty and its ADA is in the vault.
      await poll(() => chainTime(provider), (t) => t > aEnd + 1_000, 300, 1_000);
      // The crank above may already have taken all of A if A had fully vested
      // by then; otherwise this takes the rest.
      if ((await drip.locks()).some((x) => x.datum.endTime === aEnd)) await honestCrank("last crank of A");
      expect(await drip.locks()).toEqual([]);
      // A's 30, B's 3 and C's 2 ADA.
      expect((await vault.read())!.lovelace - vaultStart).toBe(35n * ADA);
    },
    900_000,
  );
});
