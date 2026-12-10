// End-to-end test of the agent vault on a real local devnet (Yaci DevKit),
// covering spec/agent-vault.md: the happy path (create, refill with the
// protocol fee, pay a seller from the float, pay a seller from the vault, a
// co-signed large payment, an owner deposit that pays no fee), every attack the
// spec names (over budget, backdated period, expired key, wrong agent key,
// frozen fleet, missing co-sign) and every fee attack (underpaid, wrong
// address, one fee output for two vaults, fee values above the ceiling), and
// the owner closing a vault while the fee config is broken.
//
// Attacks are built with LetThroughEvaluator, so each one is signed and sent
// to the node, and the test checks the node refused it and the vault is
// unchanged. Runs only when a devnet is up (INDEXER_URL) and the blueprint is
// bundled; `just test` starts the devnet. With CARDANO_INIT_REQUIRE_DEVNET set,
// a missing blueprint fails instead of skipping.

import { existsSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, minCoin, type NetworkInput, output, TxBuilder, YaciProvider } from "@meshsdk/core";
import { walletDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../src/blueprint.js";
import {
  ADA_BUDGET,
  chainTime,
  type ChainInput,
  Fleet,
  feeConfigToData,
  fleetConfigData,
  launchSettingsInstance,
  planVault,
  ProtocolFee,
  Vault,
  type VaultContext,
  vaultDatum,
  type VaultDeployment,
} from "../src/vault.js";
import {
  type Account,
  devnetNetwork,
  fundedAccount,
  LetThroughEvaluator,
  poll,
  submit,
  wait,
  waitForHash,
} from "./devnet.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
const canRun = indexerUrl !== "" && hasBundledBlueprint();

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("agent vault on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const ADA = 1_000_000n;
const DAY = 86_400_000;

/** The devnet fee config: 1% with a 1 ADA floor (both at the ceilings). */
const FEE = { rateBps: 100, floor: 1_000_000n };

function lovelaceAt(utxos: { output: { amount: { unit: string; quantity: string }[] } }[]): bigint {
  return utxos
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === "lovelace")
    .reduce((s, a) => s + BigInt(a.quantity), 0n);
}

(canRun ? describe : describe.skip)("agent vault on a Yaci devnet", () => {
  it(
    "enforces the budget, key, expiry, co-sign, freeze and protocol fee",
    async () => {
      const provider = new YaciProvider(indexerUrl, adminUrl);
      const network: NetworkInput = await devnetNetwork(provider, indexerUrl, adminUrl);
      const input: ChainInput = { provider, network, proposeTtlMs: 20_000 };
      // The same chain, with attacks let through to the node.
      const attackEvaluator = new LetThroughEvaluator(new TxBuilder({ network, provider }).evaluator!);
      const attackInput: ChainInput = { ...input, evaluator: attackEvaluator };

      const [protocolKey, treasury, owner, agentA, agentB, agentE, seller] = await Promise.all([
        fundedAccount(provider, ["10", "100"]),
        fundedAccount(provider, ["5"]),
        fundedAccount(provider, ["10", "2000", "2000", "100", "100"]),
        fundedAccount(provider, ["10", "100"]),
        fundedAccount(provider, ["10", "100"]),
        fundedAccount(provider, ["10", "100"]),
        fundedAccount(provider, ["5"]),
      ]);

      // --- protocol and fleet Settings -------------------------------------
      const feeLaunch = await launchSettingsInstance({
        ...input,
        wallet: protocolKey.wallet,
        current: feeConfigToData({ treasury: treasury.address, ...FEE }),
        applyDelay: 5_000,
      });
      await submit(provider, feeLaunch.built);
      const protocol = new ProtocolFee({ ...input, wallet: protocolKey.wallet }, feeLaunch.deployment);
      expect((await protocol.read()).current).toEqual({ treasury: treasury.address, ...FEE });

      const fleetLaunch = await launchSettingsInstance({
        ...input,
        wallet: owner.wallet,
        current: fleetConfigData([agentA.keyHash, agentB.keyHash, agentE.keyHash]),
        applyDelay: 0,
      });
      await submit(provider, fleetLaunch.built);
      const fleet = new Fleet({ ...input, wallet: owner.wallet }, fleetLaunch.deployment);
      expect((await fleet.read()).frozen).toBe(false);

      const ctx: VaultContext = { fleet: fleetLaunch.deployment, protocol: feeLaunch.deployment };
      const now = await chainTime(provider);

      const vaultParams = (agent: Account, name: string, expiresAt: number) => ({
        name,
        agent: agent.keyHash,
        float: agent.address,
        expiresAt,
        budget: ADA_BUDGET,
        interval: DAY,
        maxSpend: 200n * ADA,
        cosignAbove: 30n * ADA,
        sellers: [seller.address],
        treasury: treasury.address,
        maxTxFee: 3n * ADA,
      });

      const createVault = async (d: Omit<VaultDeployment, "seedUtxo" | "owner">, deposit: bigint) => {
        const deployment = await planVault({ ...input, ownerWallet: owner.wallet }, d);
        const vault = new Vault(input, deployment, ctx);
        const built = await vault.create(owner.wallet, [{ unit: "lovelace", quantity: deposit.toString() }]);
        await submit(provider, built);
        return { vault, deployment, built };
      };

      const a: { vault: Vault; deployment: VaultDeployment } = await createVault(vaultParams(agentA, "agent-a", now + 7 * DAY), 600n * ADA);
      const b: { vault: Vault; deployment: VaultDeployment } = await createVault(vaultParams(agentB, "agent-b", now + 7 * DAY), 300n * ADA);
      // A vault whose key expires two minutes from now, for the expiry attack.
      const e = await createVault(vaultParams(agentE, "agent-e", now + 120_000), 50n * ADA);
      const vaultA = a.vault;
      const vaultB = b.vault;

      // Measured: ADA a vault ties up besides its budget funds, all of it
      // refundable: the vault output's ledger minimum and the three spender
      // scripts' stake deposits (the reference scripts are added below).
      const params = await provider.fetchProtocolParameters();
      const stateA0 = (await vaultA.read())!;
      const vaultMinLovelace = minCoin(
        output({
          address: vaultA.address,
          value: [{ unit: vaultA.nftUnit, quantity: "1" }],
          datum: { type: "inline", data: walletDatumToData(vaultDatum(a.deployment, ctx, stateA0.state)) },
        }),
        { coinsPerUtxoSize: params.coinsPerUtxoSize },
      );
      const stakeDeposits = 3n * BigInt(params.keyDeposit);

      const treasuryBalance = async () => lovelaceAt(await provider.fetchAddressUTxOs(treasury.address));
      const tagged = async (walletHash: string) =>
        (await provider.fetchAddressUTxOs(treasury.address)).filter((u) => u.output.plutusData !== undefined && u.output.plutusData.includes(walletHash));

      // --- happy path: refill the float, pay the treasury -------------------
      const treasury0 = await treasuryBalance();
      const refill = await vaultA.spend(agentA.wallet, 10n * ADA);
      await submit(provider, refill);
      const stateA1 = (await vaultA.read())!;
      // 1% of 10 ADA is 0.1 ADA, under the 1 ADA floor; the output carries the
      // ledger minimum the client puts in a tagged output (1.3 ADA).
      expect(await treasuryBalance()).toBe(treasury0 + 1_300_000n);
      expect(await tagged(vaultA.walletHash)).toHaveLength(1);
      expect(stateA1.lovelace).toBe(stateA0.lovelace - 11_300_000n);
      expect(stateA1.state.accSpend).toBe(11_300_000n);
      const refillNetworkFee = refill.fee;

      // The seller is paid from the float with an ordinary payment.
      const sellerBefore = lovelaceAt(await provider.fetchAddressUTxOs(seller.address));
      const pay = await new TxBuilder({ network, provider }).build(
        [output({ address: seller.address, value: [{ unit: "lovelace", quantity: "5000000" }] })],
        { payer: agentA.wallet },
      );
      await submit(provider, pay);
      await poll(
        async () => lovelaceAt(await provider.fetchAddressUTxOs(seller.address)),
        (l) => l === sellerBefore + 5n * ADA,
      );

      // A direct payment to an allow-listed seller from the vault.
      await submit(provider, await vaultA.spend(agentA.wallet, 5n * ADA, { to: seller.address }));
      expect(lovelaceAt(await provider.fetchAddressUTxOs(seller.address))).toBe(sellerBefore + 10n * ADA);

      // Above the co-sign amount, the owner signs too.
      const big = await vaultA.spend(agentA.wallet, 40n * ADA);
      await big.sign();
      expect(big.missing.map((k) => k.keyHash)).toContain(owner.keyHash);
      await big.sign({ signers: owner.wallet });
      await big.submit();
      await waitForHash(provider, big.txHash);
      const stateA2 = (await vaultA.read())!;
      // 11.3 + 6.3 + 41.3 ADA spent this period.
      expect(stateA2.state.accSpend).toBe(58_900_000n);

      // An owner deposit runs no spender script and pays no fee.
      const treasuryBeforeDeposit = await treasuryBalance();
      await submit(provider, await vaultB.deposit(owner.wallet, [{ unit: "lovelace", quantity: "20000000" }]));
      expect(await treasuryBalance()).toBe(treasuryBeforeDeposit);

      // --- attacks: each is sent to the node and refused ---------------------
      const attackA = new Vault(attackInput, a.deployment, ctx);
      const attackB = new Vault(attackInput, b.deployment, ctx);
      const refused = async (name: string, vault: Vault, attempt: () => Promise<BuiltTx>, extra: Account[] = []) => {
        const before = (await vault.read())!.utxo.input;
        attackEvaluator.failed = false;
        let error: unknown;
        try {
          const built = await attempt();
          for (const w of extra) await built.sign({ signers: w.wallet });
          await built.sign();
          await built.submit();
          await waitForHash(provider, built.txHash);
        } catch (err) {
          error = err;
        }
        expect(error, `${name} must be refused`).toBeDefined();
        expect(attackEvaluator.failed, `${name}: a script must fail`).toBe(true);
        expect((await vault.read())!.utxo.input, `${name}: vault unchanged`).toEqual(before);
        log.push(`refused: ${name}: ${String((error as Error)?.message ?? error).slice(0, 160)}`);
      };
      const log: string[] = [];

      // Over budget: 58.9 spent, a further 150 ADA (+ fee) passes 200.
      await refused("over budget", attackA, () => attackA.spend(agentA.wallet, 150n * ADA), [owner]);

      // Backdated: a validity range reaching into the previous period.
      const t = await chainTime(provider);
      await refused("backdated period", attackA, () =>
        attackA.spend(agentA.wallet, 1n * ADA, { now: t - DAY, validUntil: t + 60_000 }),
      );

      // Wrong agent key: agent B (a fleet member) signs and pays for vault A.
      await refused("wrong agent key", attackA, () =>
        attackA.spend(agentB.wallet, 1n * ADA, { signers: [agentB.keyHash] }),
      );

      // Missing co-sign: 40 ADA with the agent's signature only.
      await refused("missing co-sign", attackA, () =>
        attackA.spend(agentA.wallet, 40n * ADA, { signers: [agentA.keyHash] }),
      );

      // Fee underpaid: at 1%, 140 ADA owes 1.4 ADA; pay 1.3. Vault A has
      // spent 58.9 ADA this period, so this runs on vault B.
      await refused("fee underpaid", attackB, () =>
        attackB.spend(agentB.wallet, 140n * ADA, { feeOverride: { lovelace: 1_300_000n } }),
        [owner],
      );

      // Fee to the wrong address: an allow-listed seller instead of the treasury.
      await refused("fee to the wrong address", attackB, () =>
        attackB.spend(agentB.wallet, 1n * ADA, { feeOverride: { address: seller.address } }),
      );

      // Two vault spends only fit in one transaction with reference scripts.
      let referenceScriptsLovelace = 0n;
      for (const v of [a, b]) {
        const pub = await v.vault.publishReferenceScripts(owner.wallet);
        await submit(provider, pub.built);
        v.deployment = { ...v.deployment, refs: pub.refs };
        if (v === a) {
          referenceScriptsLovelace = lovelaceAt(
            (await provider.fetchUTxOs(pub.built.txHash)).filter((u) => u.output.address === v.vault.referenceAddress),
          );
        }
      }
      const refA = new Vault(input, a.deployment, ctx);
      const refB = new Vault(input, b.deployment, ctx);
      const refAttackA = new Vault(attackInput, a.deployment, ctx);
      const refAttackB = new Vault(attackInput, b.deployment, ctx);

      // A refill through reference scripts costs less in network fee.
      const refRefill = await refA.spend(agentA.wallet, 1n * ADA);
      await submit(provider, refRefill);
      const refillNetworkFeeWithRefs = refRefill.fee;

      // One fee output for two vaults: A and B spend together, one fee tagged A.
      const tNow = await chainTime(provider);
      const partsA = await refAttackA.spendParts(1n * ADA, { now: tNow });
      const partsB = await refAttackB.spendParts(1n * ADA, { now: tNow });
      const withoutFee = partsB.slice(0, -1); // drop B's own fee output
      await refused("one fee output for two vaults", attackA, () =>
        new TxBuilder({ network, provider, evaluator: attackEvaluator }).build([...partsA, ...withoutFee], {
          payer: agentA.wallet,
        }),
        [agentB],
      );
      // Control: the same pair with a fee output each goes through.
      const both = await new TxBuilder({ network, provider }).build(
        [...(await refA.spendParts(1n * ADA)), ...(await refB.spendParts(1n * ADA))],
        { payer: agentA.wallet },
      );
      await both.sign({ signers: agentB.wallet });
      await submit(provider, both);
      expect(await tagged(vaultA.walletHash)).toHaveLength(5);
      expect(await tagged(vaultB.walletHash)).toHaveLength(1);

      // Expired key: vault E's key expired; a spend valid past it is refused.
      const ePlan = e.deployment;
      await poll(() => chainTime(provider), (time) => time > ePlan.expiresAt, 180, 1000);
      const attackE = new Vault(attackInput, ePlan, ctx);
      const tE = await chainTime(provider);
      await refused("expired key", attackE, () =>
        attackE.spend(agentE.wallet, 1n * ADA, { now: tE, validUntil: tE + 60_000 }),
      );

      // --- fleet freeze -------------------------------------------------------
      const freezeStart = Date.now();
      const freeze = await fleet.proposeFreeze();
      await submit(provider, freeze.built);
      await poll(() => chainTime(provider), (time) => time >= freeze.applyAfter, 120, 1000);
      await submit(provider, await fleet.applyPending());
      expect((await fleet.read()).frozen).toBe(true);
      await refused("frozen fleet", attackB, () => attackB.spend(agentB.wallet, 1n * ADA));
      const freezeToRefusalMs = Date.now() - freezeStart;

      const unfreeze = await fleet.proposeUnfreeze();
      await submit(provider, unfreeze.built);
      await poll(() => chainTime(provider), (time) => time >= unfreeze.applyAfter, 120, 1000);
      await submit(provider, await fleet.applyPending());
      expect((await fleet.read()).frozen).toBe(false);
      await submit(provider, await vaultB.spend(agentB.wallet, 1n * ADA));

      // --- fee values above the ceiling, then the owner closes --------------
      const bad = await protocol.proposeFee({ treasury: treasury.address, rateBps: 200, floor: 1_000_000n }, { unchecked: true });
      await submit(provider, bad.built);
      await poll(() => chainTime(provider), (time) => time >= bad.applyAfter, 120, 1000);
      await submit(provider, await protocol.applyFee());
      expect((await protocol.read()).current.rateBps).toBe(200);
      await refused("fee values above the ceiling", attackB, () => attackB.spend(agentB.wallet, 1n * ADA));

      // The owner can still close a vault and take everything back.
      const vaultALovelace = (await vaultA.read())!.lovelace;
      const ownerBefore = lovelaceAt(await provider.fetchAddressUTxOs(owner.address));
      const close = await vaultA.close(owner.wallet);
      await submit(provider, close);
      expect(await vaultA.read()).toBeNull();
      const ownerAfter = lovelaceAt(await provider.fetchAddressUTxOs(owner.address));
      // Vault funds plus the three stake deposits come back, less the network fee.
      expect(ownerAfter).toBe(ownerBefore + vaultALovelace + 3n * BigInt(params.keyDeposit) - close.fee);

      // Fixing the fee config brings agent spends back.
      const fix = await protocol.proposeFee({ treasury: treasury.address, ...FEE });
      await submit(provider, fix.built);
      await poll(() => chainTime(provider), (time) => time >= fix.applyAfter, 120, 1000);
      await submit(provider, await protocol.applyFee());
      await submit(provider, await vaultB.spend(agentB.wallet, 1n * ADA));

      const measurements = {
        vaultOutputMinLovelace: vaultMinLovelace.toString(),
        stakeDepositsLovelace: stakeDeposits.toString(),
        referenceScriptsLovelace: referenceScriptsLovelace.toString(),
        refundableLovelacePerVault: (vaultMinLovelace + stakeDeposits + referenceScriptsLovelace).toString(),
        networkFeePerRefillLovelace: refillNetworkFee.toString(),
        networkFeePerRefillWithReferenceScriptsLovelace: refillNetworkFeeWithRefs.toString(),
        freezeToFirstRefusedSpendMs: freezeToRefusalMs,
        proposeTtlMs: input.proposeTtlMs,
        refused: log,
      };
      console.log(JSON.stringify(measurements, null, 2));
      const out = (process.env.VAULT_MEASUREMENTS_OUT ?? "").trim();
      if (out) writeFileSync(out, `${JSON.stringify(measurements, null, 2)}\n`);
      await wait(0);
    },
    1_500_000,
  );
});
