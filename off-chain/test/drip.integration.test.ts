// End-to-end test of the vesting drip (spec/agent-vault.md, "Vesting drip";
// HACK-9 change 6) on a local Yaci devnet: the owner locks ADA to vest into a
// vault, a third party cranks the vested part, the vault gains exactly what
// the lock released, and the node refuses a crank that diverts part of the
// release or claims without depositing into the vault. Runs only when a devnet
// is up (INDEXER_URL) and the blueprint is bundled; `just test` starts it.

import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, type MeshWallet, TxBuilder, YaciProvider } from "@meshsdk/core";
import { claimParts } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../src/blueprint.js";
import { claimable, Drip } from "../src/drip.js";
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

const lovelaceIn = (utxo: { output: { amount: { unit: string; quantity: string }[] } }) =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

(canRun ? describe : describe.skip)("vesting drip on a Yaci devnet", () => {
  it(
    "feeds the vault exactly what has vested and refuses a crank that diverts it",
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

      // The owner registers the forwarder and locks 30 ADA to vest over three minutes.
      const drip = new Drip(input, vault);
      await submit(provider, await drip.register(owner.wallet));
      const start = await chainTime(provider);
      const end = start + 180_000;
      await submit(provider, await drip.lock(owner.wallet, 30n * ADA, start, end, end + DAY, deployment.owner));
      const [lock] = await drip.locks();
      expect(lock?.locked).toBe(30n * ADA);

      // An attack is refused by the node for a failing script, and leaves
      // both the lock and the vault where they were.
      const attackDrip = new Drip(attackInput, new Vault(attackInput, deployment, ctx));
      const refused = async (name: string, build: () => Promise<BuiltTx>, signer: MeshWallet) => {
        const lockBefore = (await drip.locks())[0]!.utxo.input;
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
        expect((await drip.locks())[0]!.utxo.input, `${name}: lock unchanged`).toEqual(lockBefore);
        expect((await vault.read())!.utxo.input, `${name}: vault unchanged`).toEqual(vaultBefore);
      };

      await wait(40_000);

      // Diverting 1 ADA of the release: the vault would gain 1 ADA less than
      // the lock gives up, the cranker the rest.
      await refused(
        "a crank that diverts 1 ADA",
        async () => {
          const at = await chainTime(provider);
          const owed = claimable((await drip.locks())[0]!, at);
          return (await attackDrip.crank(cranker.wallet, { deposit: owed - ADA })).built;
        },
        cranker.wallet,
      );

      // Claiming with no vault in the transaction at all.
      await refused(
        "a claim that leaves the vault out",
        async () => {
          const current = (await drip.locks())[0]!;
          return new TxBuilder({ network, provider, evaluator: attackEvaluator }).build(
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

      // The honest crank, by the third party: the vault gains exactly what
      // left the lock.
      const vaultBefore = (await vault.read())!.lovelace;
      const lockBefore = (await drip.locks())[0]!.locked;
      const first = await drip.crank(cranker.wallet);
      expect(first.amount > 0n && first.amount < 30n * ADA).toBe(true);
      await submit(provider, first.built);
      const vaultAfter = (await vault.read())!.lovelace;
      const lockAfter = (await drip.locks())[0]!.locked;
      expect(vaultAfter - vaultBefore).toBe(first.amount);
      expect(lockBefore - lockAfter).toBe(first.amount);

      // After the end, the last crank empties the lock into the vault.
      await poll(() => chainTime(provider), (t) => t > end + 1_000, 300, 1_000);
      const last = await drip.crank(cranker.wallet);
      expect(last.amount).toBe(lockAfter);
      await submit(provider, last.built);
      expect(await drip.locks()).toEqual([]);
      expect((await vault.read())!.lovelace - vaultBefore).toBe(30n * ADA);
    },
    900_000,
  );
});
