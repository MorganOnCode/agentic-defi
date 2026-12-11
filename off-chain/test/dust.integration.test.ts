// End-to-end test of the Midnight DUST link (spec/agent-vault.md, "Midnight
// DUST link") on a local Yaci devnet, against Midnight's own mapping validator
// put on the devnet byte for byte (the same script and hash as on preprod).
// NIGHT here is a stand-in token minted by the owner: the mapping validator
// never reads it; only Midnight's node does, which no devnet runs.
//
// The owner sends NIGHT in two outputs and links it to an agent DUST address
// (the NIGHT address's payment and stake parts both the link script; both
// outputs rotated under the link). A move with a batch of one leaves an
// older output marked as still generating for the old address until a
// rotation; a second live entry is reported as a conflict, blocks a move and
// is removed by reference, and that removal re-creates the NIGHT deposited
// during the conflict, which had no single recipient; NIGHT locked with only
// a datum hash is counted apart, as this client cannot spend it; the owner freezes the fleet, removes the link
// while frozen (the NIGHT stays, under no link, until taken back) and takes
// the NIGHT back one output per transaction. A DUST key Midnight's node would
// skip is refused before anything is built. The node refuses, for a failing
// script and with nothing changed: a link, move or removal signed by the
// agent instead of the owner (built without moving NIGHT, so the link's
// withdraw-0 alone decides), a link creating two entries, a link without the
// vault on chain, a link or move while the fleet is frozen, and the agent
// taking the NIGHT. Runs only when a devnet is up (INDEXER_URL) and the
// blueprint is bundled; `just test` starts it.

import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  ForgeScript,
  type MeshWallet,
  mConStr0,
  mint,
  output,
  resolveScriptHash,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../src/blueprint.js";
import { DustLink, refOf, registerMappingStake } from "../src/dust.js";
import { dustKeyBytes } from "../src/dust-key.js";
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
// DUST addresses read from preprod's mapping entries: one as its key bytes,
// one as the bech32m text Midnight's wallets show, and one whose scalar is
// above the field order, which Midnight's node skips.
const DUST_A = "73d40ac380a646d56d74b1557cf15e682a57bab3c15747175f3be644121d832619";
const DUST_B = "mn_dust_preprod1wv89z9rnl07fqlcgr4r9jrnp9kgea5fxfte2qr7f7fk52sdrqfcsc8zkfrp";
const DUST_B_BYTES = "730e511473fbfc907f081d46590e612d919ed1264af2a00fc9f26d4541a302710c";
const OUT_OF_RANGE = "736f6af997418f523640f515f8e8d2a2f5297bf214cc5152c9fd7471542f31b6ed";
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

      // Stand-in NIGHT: 1,012 Stars under a policy only the owner signs.
      const forge = ForgeScript.withOneSignature(owner.address);
      const nightUnit = resolveScriptHash(forge) + NIGHT_NAME;
      await submit(provider, await new TxBuilder({ network, provider }).build(
        [mint.native({ script: forge, assets: { [NIGHT_NAME]: 1012n } })],
        { payer: owner.wallet },
      ));

      const link = new DustLink(input, vault, { nightUnit });
      const attack = new DustLink(attackInput, vault, { nightUnit });
      expect(link.mappingHash).toBe("7e69087d98fac5869eac14e13dfb6f98228c41e638aa2a59d1f85e9c");

      // Midnight's networks have the mapping validator's stake credential
      // registered (a move runs its withdraw-0); a devnet needs it once, and
      // an earlier run on the same devnet may have done it already.
      try {
        await submit(provider, await registerMappingStake(input, owner.wallet));
      } catch (err) {
        if (!/Registered/i.test((err as Error).message)) throw err;
      }
      await submit(provider, await link.register(owner.wallet));

      // NIGHT in two outputs, in Stars.
      await submit(provider, await link.depositNight(owner.wallet, 600n));
      await submit(provider, await link.depositNight(owner.wallet, 400n));
      const stars = async () => (await link.status()).stars;
      expect(await stars()).toBe(1000n);
      expect((await link.status()).night.length).toBe(2);

      const state = async () => ({
        entries: (await link.entries()).map(refOf),
        night: (await link.spendable()).map((u) => `${u.input.txHash}#${u.input.outputIndex}`),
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
      expect(() => dustKeyBytes(OUT_OF_RANGE)).toThrow(/not a DUST public key/);
      await expect(link.link(owner.wallet, OUT_OF_RANGE)).rejects.toThrow(/not a DUST public key/);
      await refused("a link signed by the agent", async () => (await attack.link(agent.wallet, DUST_A, {}, { signer: agent.keyHash, noRotation: true })).built, agent.wallet);
      await refused("a link creating two entries", async () => (await attack.link(owner.wallet, DUST_A, {}, { entries: 2 })).built, owner.wallet);
      await refused("a link without the vault on chain", async () => (await attack.link(owner.wallet, DUST_A, {}, { withoutVault: true })).built, owner.wallet);

      const linked = await link.link(owner.wallet, DUST_A);
      expect([linked.rotated, linked.pending], "both NIGHT outputs rotated in the link").toEqual([2, 0]);
      await submit(provider, linked.built);
      const [entryA, ...moreA] = await link.linked();
      expect(moreA, "one entry").toEqual([]);
      expect(entryA?.dustAddress).toBe(DUST_A);
      expect(entryA?.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity).toBe(MAPPING_ENTRY_LOVELACE.toString());
      const afterLink = await link.status();
      expect(afterLink.night.map((n) => [n.utxo.input.txHash, n.current]), "the NIGHT moved into one output under the link").toEqual([[linked.built.txHash, true]]);
      expect([afterLink.stars, afterLink.pending]).toEqual([1000n, 0]);
      // Read the confirmed NIGHT output's address on its own: both its
      // payment and its stake part must be the link script, the credential
      // the entry names.
      const confirmed = (await provider.fetchUTxOs(linked.built.txHash)).find((u) => u.output.amount.some((a) => a.unit === nightUnit));
      const parts = deserializeAddress(confirmed!.output.address);
      expect(parts.scriptHash, "NIGHT output's payment part").toBe(link.hash);
      expect(parts.stakeScriptCredentialHash, "NIGHT output's stake part").toBe(link.hash);
      await expect(link.link(owner.wallet, DUST_B)).rejects.toThrow(/already linked/);

      // --- move, in two steps: a batch of one leaves the older output on the
      // old address until it is rotated -------------------------------------
      await submit(provider, await link.depositNight(owner.wallet, 5n));
      await refused("a move signed by the agent", async () => (await attack.move(agent.wallet, DUST_B, {}, { signer: agent.keyHash, noRotation: true })).built, agent.wallet);
      const moved = await link.move(owner.wallet, DUST_B, { maxInputs: 1 });
      expect([moved.rotated, moved.pending], "a batch of one: one output rotated, one left").toEqual([1, 1]);
      await submit(provider, moved.built);
      const [entryB, ...moreB] = await link.linked();
      expect(moreB, "still one entry").toEqual([]);
      expect(entryB?.dustAddress, "the bech32m address is stored as its key bytes").toBe(DUST_B_BYTES);
      const partial = await link.status();
      expect(partial.pending, "one output still generates for the old address").toBe(1);
      expect(partial.night.filter((n) => n.current).map((n) => n.utxo.input.txHash), "the rotated output belongs to the move").toEqual([moved.built.txHash]);
      const rotation = await link.rotate(owner.wallet);
      expect([rotation.rotated, rotation.pending]).toEqual([1, 0]);
      await submit(provider, rotation.built);
      const complete = await link.status();
      expect([complete.pending, complete.night.every((n) => n.current), complete.stars], "every output now under the new address").toEqual([0, true, 1005n]);
      await expect(link.rotate(owner.wallet)).rejects.toThrow(/nothing to rotate/);

      // --- a second live entry is a conflict: reported, blocks a move, and
      // the owner clears it by reference ----------------------------------------
      const second = await attack.link(owner.wallet, DUST_A, {}, { unchecked: true, noRotation: true });
      await submit(provider, second.built);
      const duringConflict = await link.depositNight(owner.wallet, 3n);
      await submit(provider, duringConflict);
      const conflict = await link.status();
      expect(conflict.linked.length, "two live entries").toBe(2);
      expect(conflict.pending, "no single link to rotate under").toBe(0);
      await expect(link.move(owner.wallet, DUST_A)).rejects.toThrow(/ambiguous/);
      const extra = conflict.linked.find((e) => e.utxo.input.txHash === second.built.txHash)!;
      // Review finding recover-outputs-created-during-conflict: the 3 Stars
      // were made while two entries stood, so Midnight recorded no recipient
      // for them. Ending the conflict re-creates every output made since the
      // remaining entry, in the removal itself, so a later read finds nothing
      // uncertain: the move's 1,000 Stars (made with that entry), the 5
      // rotated after it and the 3, all merged into one output.
      await expect(link.remove(owner.wallet, refOf(extra), {}, { maxInputs: 1 }), "too many to re-create in one batch").rejects.toThrow(/take NIGHT back first/);
      const resolved = await link.remove(owner.wallet, refOf(extra));
      expect([resolved.rotated, resolved.pending], "every output made since the remaining entry is re-created").toEqual([3, 0]);
      await submit(provider, resolved.built);
      expect((await link.linked()).map((e) => e.dustAddress), "the original entry stays").toEqual([DUST_B_BYTES]);
      const afterConflict = await link.status();
      expect(
        afterConflict.night.map((n) => [n.stars, n.utxo.input.txHash === resolved.built.txHash, n.current]),
        "all 1,008 Stars now come from the removal, under the remaining link",
      ).toEqual([[1008n, true, true]]);

      // --- freeze: no new link or move; removal and NIGHT stay the owner's ---
      const freeze = await fleet.proposeFreeze();
      await submit(provider, freeze.built);
      await poll(() => chainTime(provider), (time) => time >= freeze.applyAfter, 120, 1000);
      await submit(provider, await fleet.applyPending());
      expect((await fleet.read()).frozen).toBe(true);
      await expect(link.move(owner.wallet, DUST_A)).rejects.toThrow(/frozen/);
      await refused("a move while the fleet is frozen", async () => (await attack.move(owner.wallet, DUST_A, {}, { unchecked: true })).built, owner.wallet);
      await refused("a removal signed by the agent", async () => (await attack.remove(agent.wallet, undefined, { signer: agent.keyHash })).built, agent.wallet);

      // Other registrations may share the mapping address on this devnet, so
      // the burn is read as this link's entry gone and one token fewer there.
      const tokensAtMapping = async () =>
        (await provider.fetchAddressUTxOs(link.mappingAddress))
          .flatMap((u) => u.output.amount)
          .filter((a) => a.unit === link.mappingHash)
          .reduce((n, a) => n + BigInt(a.quantity), 0n);
      const tokensBefore = await tokensAtMapping();
      const removal = (await link.remove(owner.wallet)).built;
      await submit(provider, removal);
      expect(await link.entries(), "no entry names the link").toEqual([]);
      expect(await tokensAtMapping(), "one auth token fewer at the mapping").toBe(tokensBefore - 1n);
      const removalOutputs = (await provider.fetchUTxOs(removal.txHash)).flatMap((u) => u.output.amount);
      expect(removalOutputs.filter((a) => a.unit === link.mappingHash), "the removal keeps no auth token").toEqual([]);
      const cut = await link.status();
      expect([cut.stars, cut.night.map((n) => n.current)], "the NIGHT is still there, under no single link, until taken back").toEqual([1008n, [null]]);

      await refused("a link while the fleet is frozen", async () => (await attack.link(owner.wallet, DUST_A, {}, { unchecked: true })).built, owner.wallet);
      await expect(link.link(owner.wallet, DUST_A)).rejects.toThrow(/frozen/);

      // --- taking the NIGHT back ends its generation: bounded and repeatable --
      await refused("the agent taking the NIGHT", async () => (await attack.takeNight(agent.wallet, {}, { signer: agent.keyHash })).built, agent.wallet);
      await submit(provider, await link.depositNight(owner.wallet, 3n));
      // Review finding report-unspendable-night: 1 Star sent with only a
      // datum hash, which this client cannot spend, is counted on its own.
      await submit(provider, await new TxBuilder({ network, provider }).build(
        [output({ address: link.nightAddress, value: [{ unit: nightUnit, quantity: "1" }], datum: { type: "hash", data: mConStr0([]) } })],
        { payer: owner.wallet },
      ));
      expect((await link.status()).hashOnly, "the datum-hash output is counted apart").toEqual({ outputs: 1, stars: 1n });
      const first = await link.takeNight(owner.wallet, { maxInputs: 1 });
      expect([first.taken, first.left, first.hashOnly]).toEqual([1, 1, 1]);
      await submit(provider, first.built);
      const last = await link.takeNight(owner.wallet, { maxInputs: 1 });
      expect([last.taken, last.left, last.hashOnly]).toEqual([1, 0, 1]);
      await submit(provider, last.built);
      expect(await stars()).toBe(0n);
      await expect(link.takeNight(owner.wallet), "the datum-hash output is named, not reported as nothing").rejects.toThrow(/datum hash/);
      const ownerNight = (await provider.fetchAddressUTxOs(owner.address))
        .flatMap((u) => u.output.amount)
        .filter((a) => a.unit === nightUnit)
        .reduce((s, a) => s + BigInt(a.quantity), 0n);
      expect(ownerNight, "every Star the client can spend is back with the owner; 1 stays under its datum hash").toBe(1011n);
    },
    900_000,
  );
});
