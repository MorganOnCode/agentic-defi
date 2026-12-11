// End-to-end test of the Midnight DUST link (spec/agent-vault.md, "Midnight
// DUST link") on a local Yaci devnet, against Midnight's own mapping validator
// put on the devnet byte for byte (the same script and hash as on preprod).
// NIGHT here is a stand-in token minted by the owner: the mapping validator
// never reads it; only Midnight's node does, which no devnet runs.
//
// The owner links the vault's NIGHT to an agent DUST address, moves the link
// to another, freezes the fleet, removes the link while frozen and takes the
// NIGHT back. The node refuses, for a failing script and with nothing changed:
// a link or move or removal signed by the agent instead of the owner, a link
// creating two entries, a link without the vault on chain, a link or move
// while the fleet is frozen, and the agent taking the NIGHT. Runs only when a
// devnet is up (INDEXER_URL) and the blueprint is bundled; `just test` starts it.

import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, ForgeScript, type MeshWallet, mint, resolveScriptHash, TxBuilder, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../src/blueprint.js";
import { DustLink, registerMappingStake } from "../src/dust.js";
import { MAPPING_ENTRY_LOVELACE } from "../src/midnight-mapping.js";
import {
  ADA_BUDGET,
  chainTime,
  type ChainInput,
  feeConfigToData,
  Fleet,
  fleetConfigData,
  launchSettingsInstance,
  planVault,
  Vault,
  type VaultContext,
} from "../src/vault.js";
import { devnetNetwork, fundedAccount, LetThroughEvaluator, nodeReason, poll, submit } from "./devnet.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const ADA = 1_000_000n;
const DAY = 86_400_000;
const SCRIPT_FAILURE = /ValidationTagMismatch|PlutusFailure/;
// Two 33-byte DUST addresses in the shape preprod's entries hold.
const DUST_A = "73d40ac380a646d56d74b1557cf15e682a57bab3c15747175f3be644121d832619";
const DUST_B = "02".padEnd(66, "b");
// "NIGHT" in hex: the stand-in token's name.
const NIGHT_NAME = "4e49474854";

(canRun ? describe : describe.skip)("Midnight DUST link on a Yaci devnet", () => {
  it(
    "lets only the owner link, move and remove the vault's DUST, and the freeze stop new links",
    async () => {
      const provider = new YaciProvider(indexerUrl, adminUrl);
      const network = await devnetNetwork(provider, indexerUrl, adminUrl);
      const input: ChainInput = { provider, network, proposeTtlMs: 20_000, spendTtlMs: 20_000 };
      const attackEvaluator = new LetThroughEvaluator(new TxBuilder({ network, provider }).evaluator!);
      const attackInput: ChainInput = { ...input, evaluator: attackEvaluator };

      const protocolKey = await fundedAccount(provider, ["10", "100"]);
      const treasury = await fundedAccount(provider, ["5"]);
      const owner = await fundedAccount(provider, ["10", "300"]);
      const agent = await fundedAccount(provider, ["10", "10"]);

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
      const fleet = new Fleet({ ...input, wallet: owner.wallet }, ctx.fleet);

      const now = await chainTime(provider);
      const deployment = await planVault(
        { ...input, ownerWallet: owner.wallet },
        {
          name: "dust-vault",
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
      await submit(provider, await vault.create(owner.wallet, [{ unit: "lovelace", quantity: (50n * ADA).toString() }]));

      const link = new DustLink(input, vault);
      const attack = new DustLink(attackInput, vault);
      expect(link.mappingHash).toBe("7e69087d98fac5869eac14e13dfb6f98228c41e638aa2a59d1f85e9c");

      // Midnight's networks have the mapping validator's stake credential
      // registered (a move runs its withdraw-0); this devnet needs it once.
      await submit(provider, await registerMappingStake(input, owner.wallet));
      await submit(provider, await link.register(owner.wallet));

      // Stand-in NIGHT: 1,000 units under a policy only the owner signs.
      const forge = ForgeScript.withOneSignature(owner.address);
      const nightUnit = resolveScriptHash(forge) + NIGHT_NAME;
      await submit(provider, await new TxBuilder({ network, provider }).build(
        [mint.native({ script: forge, assets: { [NIGHT_NAME]: 1000n } })],
        { payer: owner.wallet },
      ));
      await submit(provider, await link.depositNight(owner.wallet, [{ unit: nightUnit, quantity: "1000" }]));
      const nightHeld = async () =>
        (await link.status()).held.find((a) => a.unit === nightUnit)?.quantity ?? "0";
      expect(await nightHeld()).toBe("1000");

      const state = async () => ({
        entries: (await link.entries()).map((e) => `${e.utxo.input.txHash}#${e.utxo.input.outputIndex}`),
        night: (await link.nightUtxos()).map((u) => `${u.input.txHash}#${u.input.outputIndex}`),
      });
      const refused = async (name: string, build: () => Promise<BuiltTx>, signer: MeshWallet) => {
        const before = await state();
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
        expect(await state(), `${name}: entries and NIGHT unchanged`).toEqual(before);
      };

      // --- link -------------------------------------------------------------
      await refused("a link signed by the agent", () => attack.link(agent.wallet, DUST_A, { signer: agent.keyHash }), agent.wallet);
      await refused("a link creating two entries", () => attack.link(owner.wallet, DUST_A, { entries: 2 }), owner.wallet);
      await refused("a link without the vault on chain", () => attack.link(owner.wallet, DUST_A, { withoutVault: true }), owner.wallet);

      const linked = await link.link(owner.wallet, DUST_A);
      await submit(provider, linked);
      const [entryA, ...moreA] = await link.entries();
      expect(moreA, "one entry").toEqual([]);
      expect(entryA?.dustAddress).toBe(DUST_A);
      expect(entryA?.authentic, "the entry holds the mapping's auth token").toBe(true);
      expect(entryA?.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity).toBe(MAPPING_ENTRY_LOVELACE.toString());
      expect((await link.nightUtxos()).map((u) => u.input.txHash), "the NIGHT moved in the link").toEqual([linked.txHash]);
      expect(await nightHeld()).toBe("1000");
      await expect(link.link(owner.wallet, DUST_B)).rejects.toThrow(/already linked/);

      // --- move -------------------------------------------------------------
      await refused("a move signed by the agent", () => attack.move(agent.wallet, DUST_B, { signer: agent.keyHash }), agent.wallet);
      await submit(provider, await link.move(owner.wallet, DUST_B));
      const [entryB, ...moreB] = await link.entries();
      expect(moreB, "still one entry").toEqual([]);
      expect(entryB?.dustAddress).toBe(DUST_B);
      expect(entryB?.authentic).toBe(true);

      // --- freeze: no new link or move; removal and NIGHT stay the owner's ---
      const freeze = await fleet.proposeFreeze();
      await submit(provider, freeze.built);
      await poll(() => chainTime(provider), (time) => time >= freeze.applyAfter, 120, 1000);
      await submit(provider, await fleet.applyPending());
      expect((await fleet.read()).frozen).toBe(true);
      await expect(link.move(owner.wallet, DUST_A)).rejects.toThrow(/frozen/);
      await refused("a move while the fleet is frozen", () => attack.move(owner.wallet, DUST_A, { unchecked: true }), owner.wallet);
      await refused("a removal signed by the agent", () => attack.remove(agent.wallet, { signer: agent.keyHash }), agent.wallet);

      await submit(provider, await link.remove(owner.wallet));
      expect(await link.entries(), "no entry names the link").toEqual([]);
      const tokens = (await provider.fetchAddressUTxOs(link.mappingAddress)).flatMap((u) => u.output.amount).filter((a) => a.unit === link.mappingHash);
      expect(tokens, "the auth token is burned").toEqual([]);

      await refused("a link while the fleet is frozen", () => attack.link(owner.wallet, DUST_A, { unchecked: true }), owner.wallet);
      await expect(link.link(owner.wallet, DUST_A)).rejects.toThrow(/frozen/);

      await refused("the agent taking the NIGHT", () => attack.takeNight(agent.wallet, { signer: agent.keyHash }), agent.wallet);
      await submit(provider, await link.takeNight(owner.wallet));
      expect(await nightHeld()).toBe("0");
      const ownerNight = (await provider.fetchAddressUTxOs(owner.address))
        .flatMap((u) => u.output.amount)
        .filter((a) => a.unit === nightUnit)
        .reduce((s, a) => s + BigInt(a.quantity), 0n);
      expect(ownerNight, "the NIGHT is back with the owner").toBe(1000n);
    },
    900_000,
  );
});
