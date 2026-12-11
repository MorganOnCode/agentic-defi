// End-to-end test of the agent vault on a real local devnet (Yaci DevKit),
// covering spec/agent-vault.md: the happy path (create, refill with the
// protocol fee, pay a seller from the float, pay a seller from the vault, a
// co-signed large payment, an owner deposit that pays no fee, a token-budget
// refill), every attack the spec names (over budget, backdated period, expired
// key, wrong agent key, frozen fleet, missing co-sign, taking a non-budget
// asset) and every fee attack (underpaid, wrong address, one fee output for two
// vaults, fee values above the ceiling, applying a fee change before its
// delay), and the owner closing a vault while the fee config is broken.
//
// Attacks are built with LetThroughEvaluator, so each one is signed and sent
// to the node. An attack passes only when the local evaluation failed a
// script and the node refused the transaction for a failing script (not for
// funds, fees or anything else), with every vault it touches unchanged. Runs only when a devnet is up (INDEXER_URL) and the blueprint is
// bundled; `just test` starts the devnet. With CARDANO_INIT_REQUIRE_DEVNET set,
// a missing blueprint fails instead of skipping.

import { existsSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  type MeshWallet,
  mint,
  minCoin,
  type NetworkInput,
  output,
  type PartEntry,
  resolveNativeScriptHash,
  spend,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";
import { applyParts, walletDatumToData, walletDepositParts } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../src/blueprint.js";
import {
  ADA_BUDGET,
  type BudgetAsset,
  chainTime,
  type ChainInput,
  Fleet,
  feeConfigToData,
  fleetConfigData,
  launchSettingsInstance,
  planVault,
  ProtocolFee,
  settingsScriptOf,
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
  nodeReason,
  poll,
  submit,
  topup,
  wait,
  waitForHash,
} from "./devnet.js";
import { AgentClient, cosignAndSubmit, type PendingCosign, verifyPending } from "../src/agent.js";
import { feesByAsset, trailRows, vaultHistory, vaultSpends } from "../src/history.js";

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
const FEE = { rateBps: 100, floor: 1_000_000n, tokenFloors: [] as { unit: string; floor: bigint }[] };

/** How the Conway ledger reports a Plutus script that failed in phase 2. */
const SCRIPT_FAILURE = /ValidationTagMismatch|PlutusFailure/;

function quantityAt(utxos: { output: { amount: { unit: string; quantity: string }[] } }[], unit: string): bigint {
  return utxos
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === unit)
    .reduce((s, a) => s + BigInt(a.quantity), 0n);
}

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
      // Yaci keeps no transaction bytes, so the trail checks below read every
      // transaction this test submits through `withBytes`, which serves those
      // bytes on Blockfrost's route as a provider that keeps them does.
      const submitted = new Map<string, string>();
      const submitTx = provider.submitTx.bind(provider);
      provider.submitTx = async (tx: string) => {
        const hash = await submitTx(tx);
        submitted.set(hash, tx);
        return hash;
      };
      const withBytes = new Proxy(provider, {
        get(target, key, recv) {
          if (key === "get") {
            return async (url: string) => {
              const m = /^txs\/([0-9a-f]{64})\/cbor$/.exec(url);
              return m && submitted.has(m[1]!) ? { cbor: submitted.get(m[1]!) } : target.get(url);
            };
          }
          const v = Reflect.get(target, key, recv);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const network: NetworkInput = await devnetNetwork(provider, indexerUrl, adminUrl);
      const input: ChainInput = { provider, network, proposeTtlMs: 20_000, spendTtlMs: 20_000 };
      // The same chain, with attacks let through to the node.
      const attackEvaluator = new LetThroughEvaluator(new TxBuilder({ network, provider }).evaluator!);
      const attackInput: ChainInput = { ...input, evaluator: attackEvaluator };
      const attackBuilder = () => new TxBuilder({ network, provider, evaluator: attackEvaluator });

      // One at a time: see fundedAccount.
      const protocolKey = await fundedAccount(provider, ["10", "100"]);
      const treasury = await fundedAccount(provider, ["5"]);
      const owner = await fundedAccount(provider, ["10", "2000", "2000", "100", "100"]);
      const agentA = await fundedAccount(provider, ["10", "100"]);
      const agentB = await fundedAccount(provider, ["10", "100"]);
      const agentE = await fundedAccount(provider, ["10", "100"]);
      const seller = await fundedAccount(provider, ["5"]);
      // An agent whose float starts too small for its first purchase (5 ADA
      // of float for a 5 ADA purchase), but enough to pay a refill's network
      // fee and change.
      const agentP = await fundedAccount(provider, ["5"]);
      // An agent whose purchase needs a refill that fits the budget left only
      // until the refill's own network fee is counted (see below).
      const agentR = await fundedAccount(provider, ["5"]);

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
        current: fleetConfigData([agentA.keyHash, agentB.keyHash, agentE.keyHash, agentP.keyHash, agentR.keyHash]),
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
        budget: ADA_BUDGET as BudgetAsset,
        interval: DAY,
        maxSpend: 200n * ADA,
        cosignAbove: 30n * ADA,
        sellers: [seller.address],
        treasury: treasury.address,
        maxTxFee: 3n * ADA,
      });

      const createVault = async (d: Omit<VaultDeployment, "seedUtxo" | "owner">, deposit: { unit: string; quantity: string }[]) => {
        const deployment = await planVault({ ...input, ownerWallet: owner.wallet }, d);
        const vault = new Vault(input, deployment, ctx);
        const built = await vault.create(owner.wallet, deposit);
        await submit(provider, built);
        return { vault, deployment, built };
      };
      const lovelace = (n: bigint) => [{ unit: "lovelace", quantity: n.toString() }];

      const a: { vault: Vault; deployment: VaultDeployment; built: BuiltTx } = await createVault(vaultParams(agentA, "agent-a", now + 7 * DAY), lovelace(600n * ADA));
      const b: { vault: Vault; deployment: VaultDeployment } = await createVault(vaultParams(agentB, "agent-b", now + 7 * DAY), lovelace(300n * ADA));
      // A vault whose key expires two minutes from now, for the expiry attack.
      const e = await createVault(vaultParams(agentE, "agent-e", now + 120_000), lovelace(50n * ADA));
      // A vault with one-minute periods, for the backdating attack.
      const f = await createVault({ ...vaultParams(agentA, "agent-f", now + 7 * DAY), interval: 60_000 }, lovelace(50n * ADA));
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

      // The ledger minimum of a fee output tagged to `walletHash`, from the
      // ledger's formula: what the treasury receives when the fee owed is less.
      const taggedMin = (walletHash: string, lovelaceQty: bigint, extra: { unit: string; quantity: string }[] = []) =>
        minCoin(
          output({
            address: treasury.address,
            value: [{ unit: "lovelace", quantity: lovelaceQty.toString() }, ...extra],
            datum: { type: "inline", data: walletHash },
          }),
          { coinsPerUtxoSize: params.coinsPerUtxoSize },
        );
      const max = (x: bigint, y: bigint) => (x > y ? x : y);

      const treasuryBalance = async () => lovelaceAt(await provider.fetchAddressUTxOs(treasury.address));
      const tagged = async (walletHash: string) =>
        (await provider.fetchAddressUTxOs(treasury.address)).filter((u) => u.output.plutusData === `581c${walletHash}`);

      // A non-budget token in the ADA vault A, to show it cannot leave.
      const ownerPolicy = { type: "sig" as const, keyHash: owner.keyHash };
      const policyId = resolveNativeScriptHash(ownerPolicy);
      const usdUnit = `${policyId}${Buffer.from("USD").toString("hex")}`;
      const otherUnit = `${policyId}${Buffer.from("OTHER").toString("hex")}`;
      await submit(
        provider,
        await new TxBuilder({ network, provider }).build(
          [mint.native({ script: ownerPolicy, assets: { [usdUnit.slice(56)]: 1_000_000_000n, [otherUnit.slice(56)]: 5n } })],
          { payer: owner.wallet },
        ),
      );
      await submit(provider, await vaultA.deposit(owner.wallet, [{ unit: otherUnit, quantity: "5" }]));
      expect(quantityAt([(await vaultA.read())!.utxo], otherUnit)).toBe(5n);

      // --- happy path: refill the float, pay the treasury -------------------
      const treasury0 = await treasuryBalance();
      const before1 = (await vaultA.read())!;
      const refill = await vaultA.spend(agentA.wallet, 10n * ADA);
      await submit(provider, refill);
      const stateA1 = (await vaultA.read())!;
      // 1% of 10 ADA is 0.1 ADA, under the 1 ADA floor: the floor is owed, and
      // the treasury receives it or the ledger minimum of the tagged output.
      const fee1 = max(1_000_000n, taggedMin(vaultA.walletHash, 1_000_000n));
      expect(await treasuryBalance()).toBe(treasury0 + fee1);
      expect(await tagged(vaultA.walletHash)).toHaveLength(1);
      expect(stateA1.lovelace).toBe(before1.lovelace - 10n * ADA - fee1);
      expect(stateA1.state.accSpend).toBe(10n * ADA + fee1);
      expect(quantityAt([stateA1.utxo], otherUnit)).toBe(5n);
      const refillNetworkFee = refill.fee;

      // The spend history read back from the chain names this refill and its fee.
      const historyA = await vaultSpends(vaultA, treasury.address);
      expect(historyA.map((x) => x.txHash)).toEqual([refill.txHash]);
      expect(historyA[0]!.outflow).toBe(10n * ADA + fee1);
      expect(feesByAsset(historyA).get("lovelace")).toBe(fee1);

      // The agent pays the seller from its float through its client; the
      // float holds enough, so no refill is made.
      const sellerBefore = lovelaceAt(await provider.fetchAddressUTxOs(seller.address));
      const waitTx = (h: string) => waitForHash(provider, h);
      const paidA = await new AgentClient(vaultA, agentA.wallet).pay(seller.address, 5n * ADA, waitTx);
      expect(paidA.status).toBe("paid");
      expect(paidA.status === "paid" && paidA.refill).toBeUndefined();
      await poll(
        async () => lovelaceAt(await provider.fetchAddressUTxOs(seller.address)),
        (l) => l === sellerBefore + 5n * ADA,
      );

      // A direct payment to an allow-listed seller from the vault.
      const directPay = await vaultA.spend(agentA.wallet, 5n * ADA, { to: seller.address });
      await submit(provider, directPay);
      expect(lovelaceAt(await provider.fetchAddressUTxOs(seller.address))).toBe(sellerBefore + 10n * ADA);
      const fee2 = max(1_000_000n, taggedMin(vaultA.walletHash, 1_000_000n));

      // A float too small for the purchase: the client refills it first, by
      // what the seller's own transaction lacks, then pays. A purchase the
      // ledger cannot carry (below an output's minimum ADA) is refused before
      // any refill, so it costs the vault no fee. So is a purchase whose
      // refill would pass the 200 ADA budget left this period: the vault
      // holds 240 ADA, but no refill is sent or queued for the owner.
      const p = await createVault(vaultParams(agentP, "agent-p", now + 7 * DAY), lovelace(240n * ADA));
      const queuedP: PendingCosign[] = [];
      const clientP = new AgentClient(p.vault, agentP.wallet, { onCosign: async (q) => void queuedP.push(q) });
      const pBefore = (await p.vault.read())!;
      await expect(clientP.pay(seller.address, 100_000n, waitTx)).rejects.toThrow();
      await expect(clientP.pay(seller.address, 220n * ADA, waitTx)).rejects.toThrow(/exceeds the budget left this period/);
      expect(queuedP).toEqual([]);
      expect((await p.vault.read())!.utxo.input).toEqual(pBefore.utxo.input);
      const sellerBeforeP = lovelaceAt(await provider.fetchAddressUTxOs(seller.address));
      const paidP = await clientP.pay(seller.address, 5n * ADA, waitTx);
      if (paidP.status !== "paid" || paidP.refill?.status !== "submitted") throw new Error(`expected a refill and a payment, got ${paidP.status}`);
      await waitForHash(provider, paidP.txHash);
      expect(lovelaceAt(await provider.fetchAddressUTxOs(seller.address))).toBe(sellerBeforeP + 5n * ADA);
      expect((await p.vault.read())!.state.accSpend).toBe(paidP.refill.amount + paidP.refill.fee);

      // A refill that fits the budget left, but after which the float could
      // still not pay (the refill's own network fee comes out of the float),
      // is neither sent nor queued: the larger refill the purchase needs does
      // not fit. Vault R's budget is set from what the purchase lacks: that
      // much plus its fee fits, with 0.3 ADA to spare, less than a refill's
      // network fee.
      const rPurchase = 6n * ADA;
      const rPayer = await new TxBuilder({ network, provider }).readPayer(agentR.wallet);
      const rLacks = await new TxBuilder({ network, provider })
        .build([output({ address: seller.address, value: lovelace(rPurchase) })], { payer: { changeAddress: rPayer.changeAddress, utxos: rPayer.utxos } })
        .then(
          () => {
            throw new Error("the purchase should need a refill");
          },
          (e: { details?: { missing: bigint } }) => e.details!.missing,
        );
      const rFee = (v: Vault) => max(1_000_000n, taggedMin(v.walletHash, 1_000_000n));
      const rParams = { ...vaultParams(agentR, "agent-r", now + 7 * DAY), cosignAbove: 100n * ADA };
      const rPlan = await planVault({ ...input, ownerWallet: owner.wallet }, rParams);
      const rBudget = rLacks + rFee(new Vault(input, rPlan, ctx)) + 300_000n;
      const r = await createVault({ ...rParams, maxSpend: rBudget }, lovelace(40n * ADA));
      const queuedR: PendingCosign[] = [];
      const clientR = new AgentClient(r.vault, agentR.wallet, { onCosign: async (x) => void queuedR.push(x) });
      const rBefore = (await r.vault.read())!.utxo.input;
      await expect(clientR.pay(seller.address, rPurchase, waitTx)).rejects.toThrow(/exceeds the budget left this period/);
      expect(queuedR).toEqual([]);
      expect((await r.vault.read())!.utxo.input).toEqual(rBefore);

      // Someone pays the vault's address without its NFT: not a link in the
      // vault's chain, so the history must step over it.
      await submit(
        provider,
        await new TxBuilder({ network, provider }).build(
          [output({ address: vaultA.address, value: [{ unit: "lovelace", quantity: "2000000" }] })],
          { payer: seller.wallet },
        ),
      );

      // Above the co-sign amount the agent queues the refill for the owner,
      // who signs only after checking it is that refill and nothing else.
      const queued: PendingCosign[] = [];
      const clientA = new AgentClient(vaultA, agentA.wallet, { onCosign: async (p) => void queued.push(p) });
      const big = await clientA.requestRefill(40n * ADA);
      expect(big.status).toBe("needs-cosign");
      const pending = queued[0]!;
      expect(await verifyPending(vaultA, pending, await chainTime(provider))).toEqual([]);
      const beforeCosign = (await vaultA.read())!.utxo.input;
      // A request whose words differ from its transaction is refused.
      const tampered = { ...pending, amount: (40n * ADA - 1n).toString() };
      await expect(cosignAndSubmit(owner.wallet, vaultA, tampered)).rejects.toThrow(/Refusing to co-sign/);
      // So is an unrelated transaction presented under the request's words:
      // here an agent-signed payment from the float to itself.
      const unrelated = await new TxBuilder({ network, provider }).build(
        [output({ address: agentA.address, value: [{ unit: "lovelace", quantity: "2000000" }] })],
        { payer: agentA.wallet },
      );
      await unrelated.sign();
      const swapped = { ...pending, id: unrelated.txHash, txHash: unrelated.txHash, partialTx: unrelated.partialTx };
      const swappedProblems = await verifyPending(vaultA, swapped, await chainTime(provider));
      expect(swappedProblems).toContain("it does not spend the vault's current output");
      await expect(cosignAndSubmit(owner.wallet, vaultA, swapped)).rejects.toThrow(/Refusing to co-sign/);
      // An otherwise valid refill that also spends one of the owner's own
      // outputs, and a valid request picked under another id: the owner's
      // wallet must not even be asked to sign either.
      const signCalls: string[] = [];
      const watchedOwner = {
        signTx: async (tx: string, partial?: boolean) => {
          signCalls.push(tx);
          return owner.wallet.signTx(tx, partial);
        },
        submitTx: (tx: string) => owner.wallet.submitTx(tx),
      };
      const plan = await vaultA.spendPlan(40n * ADA);
      const ownerUtxo = (await provider.fetchAddressUTxOs(owner.address))[0]!;
      const mixed = await new TxBuilder({ network, provider }).build([...plan.parts, spend.pubKey({ utxo: ownerUtxo })], {
        payer: agentA.wallet,
      });
      await mixed.sign();
      const mixedPending = { ...pending, id: mixed.txHash, txHash: mixed.txHash, partialTx: mixed.partialTx, validUntil: plan.validUntil };
      expect(await verifyPending(vaultA, mixedPending, await chainTime(provider))).toContain(
        `it spends ${owner.address}'s funds, not only the float's`,
      );
      await expect(cosignAndSubmit(watchedOwner, vaultA, mixedPending)).rejects.toThrow(/Refusing to co-sign/);
      await expect(cosignAndSubmit(watchedOwner, vaultA, pending, mixed.txHash)).rejects.toThrow(/is not the transaction/);
      expect(signCalls).toEqual([]);
      expect((await vaultA.read())!.utxo.input).toEqual(beforeCosign);
      // The checks above outlast the request's short validity on this young
      // devnet, so the agent asks again and the owner co-signs at once.
      const again = await clientA.requestRefill(40n * ADA);
      expect(again.status).toBe("needs-cosign");
      const bigRefill = await cosignAndSubmit(owner.wallet, vaultA, queued[1]!);
      await waitForHash(provider, bigRefill);
      const stateA2 = (await vaultA.read())!;
      // 1% of 40 ADA is 0.4 ADA, under the floor again.
      const fee3 = max(1_000_000n, taggedMin(vaultA.walletHash, 1_000_000n));
      expect(stateA2.state.accSpend).toBe(10n * ADA + fee1 + 5n * ADA + fee2 + 40n * ADA + fee3);

      // Fees earned stay counted after the treasury collects its fee outputs,
      // and the refill after the unrelated receipt above is still counted.
      await submit(
        provider,
        await new TxBuilder({ network, provider }).build(
          (await tagged(vaultA.walletHash)).map((utxo) => spend.pubKey({ utxo })),
          { payer: treasury.wallet },
        ),
      );
      expect(await tagged(vaultA.walletHash)).toHaveLength(0);
      const historyA2 = await vaultSpends(vaultA, treasury.address);
      expect(historyA2).toHaveLength(3);
      expect(feesByAsset(historyA2).get("lovelace")).toBe(fee1 + fee2 + fee3);
      expect(historyA2.map((x) => x.recipients)).toEqual([[agentA.address], [seller.address], [agentA.address]]);

      // An owner deposit runs no spender script and pays no fee.
      const treasuryBeforeDeposit = await treasuryBalance();
      await submit(provider, await vaultB.deposit(owner.wallet, lovelace(20n * ADA)));
      expect(await treasuryBalance()).toBe(treasuryBeforeDeposit);
      // A deposit that also pays the treasury an output tagged with the vault
      // is still not an agent spend: nothing left the vault, so the history
      // and the fees earned do not count it.
      const bSpendsBefore = await vaultSpends(vaultB, treasury.address);
      const bNow = (await vaultB.read())!;
      await submit(
        provider,
        await new TxBuilder({ network, provider }).build(
          [
            ...walletDepositParts({
              script: vaultB.walletScript,
              walletUtxo: bNow.utxo,
              datum: vaultDatum(vaultB.deployment, ctx, bNow.state),
              deposit: lovelace(2n * ADA),
            }),
            output({ address: treasury.address, value: lovelace(2n * ADA), datum: { type: "inline", data: vaultB.walletHash } }),
          ],
          { payer: owner.wallet },
        ),
      );
      const bSpendsAfter = await vaultSpends(vaultB, treasury.address);
      expect(bSpendsAfter.map((x) => x.txHash)).toEqual(bSpendsBefore.map((x) => x.txHash));

      // --- a token budget: the rate in the token, the floor's ADA from the float
      const t = await createVault(
        {
          ...vaultParams(agentB, "agent-t", now + 7 * DAY),
          budget: { policyId, assetName: usdUnit.slice(56) },
          maxTokenFloor: 1_000_000n,
          maxSpend: 100_000_000n,
          cosignAbove: 50_000_000n,
        },
        [...lovelace(5n * ADA), { unit: usdUnit, quantity: "500000000" }],
      );
      const t0 = (await t.vault.read())!;
      const tokenRefill = await t.vault.spend(agentB.wallet, 10_000_000n);
      await submit(provider, tokenRefill);
      const t1 = (await t.vault.read())!;
      // 1% of 10,000,000 units is 100,000 units, the fee, paid in the token
      // from the vault (the ADA floor is for ADA vaults). The fee output's
      // minimum ADA comes from the float: the vault's ADA does not move.
      expect(t1.lovelace).toBe(t0.lovelace);
      expect(t1.balance).toBe(t0.balance - 10_100_000n);
      expect(t1.state.accSpend).toBe(10_100_000n);
      const tokenFee = await tagged(t.vault.walletHash);
      expect(tokenFee).toHaveLength(1);
      expect(quantityAt(tokenFee, usdUnit)).toBe(100_000n);
      expect(quantityAt(await provider.fetchAddressUTxOs(agentB.address), usdUnit)).toBe(10_000_000n);

      // --- attacks: each is sent to the node and refused for a failing script
      const log: string[] = [];
      const refused = async (name: string, vaults: Vault[], build: () => Promise<BuiltTx>, signers: MeshWallet[]) => {
        const before = await Promise.all(vaults.map(async (v) => (await v.read())!.utxo.input));
        attackEvaluator.failed = false;
        const built = await build();
        expect(attackEvaluator.failed, `${name}: the local evaluation must fail a script`).toBe(true);
        for (const w of signers) await built.sign({ signers: w });
        let error: unknown;
        try {
          await built.submit();
        } catch (err) {
          error = err;
        }
        expect(error, `${name} must be refused by the node`).toBeDefined();
        const reason = nodeReason(error);
        expect(reason, `${name}: the node must refuse it for a failing script`).toMatch(SCRIPT_FAILURE);
        for (const [i, v] of vaults.entries()) {
          expect((await v.read())!.utxo.input, `${name}: ${v.deployment.name} unchanged`).toEqual(before[i]);
        }
        log.push(`refused: ${name}: ${reason.match(SCRIPT_FAILURE)?.[0]}`);
      };
      const attackA = new Vault(attackInput, a.deployment, ctx);
      const attackB = new Vault(attackInput, b.deployment, ctx);
      const attackSpend = (v: Vault, payer: MeshWallet, amount: bigint, opts = {}) => () => v.spend(payer, amount, opts);

      // Over budget: 58+ ADA spent, a further 150 ADA (+ fee) passes 200.
      await refused("over budget", [attackA], attackSpend(attackA, agentA.wallet, 150n * ADA), [agentA.wallet, owner.wallet]);

      // Backdated: vault F has one-minute periods; a spend whose validity
      // starts in the previous period is refused.
      const tb = await chainTime(provider);
      const attackF = new Vault(attackInput, f.deployment, ctx);
      await refused(
        "backdated period",
        [attackF],
        attackSpend(attackF, agentA.wallet, 1n * ADA, { now: tb - 60_000, validUntil: tb + 15_000 }),
        [agentA.wallet],
      );

      // The budget resets each period (plan devnet step 5): vault F spends in
      // one minute-long period, then again in the next, and the second spend
      // is counted alone, not added to the first.
      const vaultF = f.vault;
      const feeF = max(1_000_000n, taggedMin(vaultF.walletHash, 1_000_000n));
      await submit(provider, await vaultF.spend(agentA.wallet, 1n * ADA));
      const f1 = (await vaultF.read())!.state;
      expect(f1.accSpend).toBe(1n * ADA + feeF);
      await poll(() => chainTime(provider), (time) => time >= f1.period + 1_000, 120, 1000);
      await submit(provider, await vaultF.spend(agentA.wallet, 1n * ADA));
      const f2 = (await vaultF.read())!.state;
      expect(f2.period).toBeGreaterThan(f1.period);
      expect(f2.accSpend).toBe(1n * ADA + feeF);

      // A payee off the allow-list: vault A pays an address it does not list.
      // The fee and every other check are right, so the library's allow-list
      // is what refuses it.
      const stranger = await fundedAccount(provider, ["1"]);
      await refused("payee off the allow-list", [attackA], attackSpend(attackA, agentA.wallet, 1n * ADA, { to: stranger.address }), [agentA.wallet]);

      // Wrong agent key: agent B signs and pays for vault A, with the change
      // going to vault A's float so the allow-list is not what refuses it.
      const partsWrongKey = async () =>
        attackBuilder().build(await attackA.spendParts(1n * ADA, { signers: [agentB.keyHash] }), {
          payer: { changeAddress: agentA.address, utxos: await provider.fetchAddressUTxOs(agentB.address) },
        });
      await refused("wrong agent key", [attackA], partsWrongKey, [agentB.wallet]);

      // Missing co-sign: 40 ADA with the agent's signature only.
      await refused(
        "missing co-sign",
        [attackA],
        attackSpend(attackA, agentA.wallet, 40n * ADA, { signers: [agentA.keyHash] }),
        [agentA.wallet],
      );

      // A non-budget asset: the 5 OTHER tokens deposited in vault A leave with a refill.
      await refused(
        "non-budget asset taken",
        [attackA],
        // 2 ADA: a payout carrying a token needs more than 1 ADA to meet the ledger minimum.
        attackSpend(attackA, agentA.wallet, 2n * ADA, { payoutExtra: [{ unit: otherUnit, quantity: "5" }] }),
        [agentA.wallet],
      );

      // Fee underpaid: at 1%, 140 ADA owes 1.4 ADA; pay 1.3. Vault A has
      // spent 58+ ADA this period, so this runs on vault B.
      await refused(
        "fee underpaid",
        [attackB],
        attackSpend(attackB, agentB.wallet, 140n * ADA, { feeOverride: { lovelace: 1_300_000n } }),
        [agentB.wallet, owner.wallet],
      );

      // Fee to the wrong address: an allow-listed seller instead of the treasury.
      await refused(
        "fee to the wrong address",
        [attackB],
        attackSpend(attackB, agentB.wallet, 1n * ADA, { feeOverride: { address: seller.address } }),
        [agentB.wallet],
      );

      // Applying a fee change before its delay: the protocol proposes, then
      // applies at once. The library refuses that locally, so the attack hands
      // it a datum claiming the delay is over; the validator reads the real one.
      const early = await protocol.proposeFee({ treasury: treasury.address, rateBps: 50, floor: 500_000n, tokenFloors: [] });
      await submit(provider, early.built);
      const pendingFee = await protocol.fetch();
      const tApply = await chainTime(provider);
      expect(tApply).toBeLessThan(early.applyAfter);
      await refused(
        "fee change applied before its delay",
        [],
        async () =>
          attackBuilder().build(
            applyParts({
              script: settingsScriptOf(feeLaunch.deployment),
              settingsUtxo: pendingFee.utxo,
              datum: {
                current: feeConfigToData({ treasury: treasury.address, ...FEE }),
                next: feeConfigToData({ treasury: treasury.address, rateBps: 50, floor: 500_000n, tokenFloors: [] }),
                nextApply: tApply,
              },
              validFrom: tApply,
              applyAuth: { kind: "key", hash: feeLaunch.deployment.authKeyHash },
            }),
            { payer: protocolKey.wallet },
          ),
        [protocolKey.wallet],
      );
      expect((await protocol.read()).current).toEqual({ treasury: treasury.address, ...FEE });
      // Let the proposal through after its delay, then restore the devnet fee.
      await poll(() => chainTime(provider), (time) => time >= early.applyAfter, 120, 1000);
      await submit(provider, await protocol.applyFee());
      // The restored fee also lists a floor for the test token, above what the
      // rate charges a 10,000,000-unit refill (100,000): the floor is owed.
      const feeWithTokenFloor = { treasury: treasury.address, ...FEE, tokenFloors: [{ unit: usdUnit, floor: 200_000n }] };
      const restore = await protocol.proposeFee(feeWithTokenFloor);
      await submit(provider, restore.built);
      await poll(() => chainTime(provider), (time) => time >= restore.applyAfter, 120, 1000);
      await submit(provider, await protocol.applyFee());
      expect((await protocol.read()).current).toEqual(feeWithTokenFloor);
      const tBefore = (await t.vault.read())!;
      const treasuryUsdBefore = quantityAt(await provider.fetchAddressUTxOs(treasury.address), usdUnit);
      await submit(provider, await t.vault.spend(agentB.wallet, 10_000_000n));
      const tAfter = (await t.vault.read())!;
      expect(tAfter.balance).toBe(tBefore.balance - 10_200_000n);
      expect(quantityAt(await provider.fetchAddressUTxOs(treasury.address), usdUnit)).toBe(treasuryUsdBefore + 200_000n);
      const tHistory = await vaultSpends(t.vault, treasury.address);
      expect(feesByAsset(tHistory).get(usdUnit)).toBe(300_000n);
      expect(tHistory.every((x) => x.feeCarrierLovelace > 0n)).toBe(true);

      // --- two vaults in one transaction ------------------------------------
      // Each vault's allow-list must admit the other's continuation output, so
      // two vaults made for this, sharing agent A's key and float, list each
      // other's address. Their seeds are fresh small UTxOs, chosen first.
      await topup(provider, owner.address, "7");
      await topup(provider, owner.address, "8");
      const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
      const seedOf = (ada: string) => {
        const u = ownerUtxos.find((x) => x.output.amount.length === 1 && x.output.amount[0]!.quantity === `${ada}000000`)!;
        return { txHash: u.input.txHash, outputIndex: u.input.outputIndex };
      };
      const pairParams = (name: string) => ({ ...vaultParams(agentA, name, now + 7 * DAY), owner: owner.keyHash });
      let c: VaultDeployment = { ...pairParams("pair-c"), seedUtxo: seedOf("7") };
      let dd: VaultDeployment = { ...pairParams("pair-d"), seedUtxo: seedOf("8") };
      const addrC = new Vault(input, c, ctx).address;
      const addrD = new Vault(input, dd, ctx).address;
      c = { ...c, sellers: [seller.address, addrD] };
      dd = { ...dd, sellers: [seller.address, addrC] };
      for (const v of [c, dd]) {
        const vault = new Vault(input, v, ctx);
        await submit(provider, await vault.create(owner.wallet, lovelace(100n * ADA)));
      }

      // Two vault spends only fit in one transaction with reference scripts.
      let referenceScriptsLovelace = 0n;
      const withRefs: Record<string, VaultDeployment> = {};
      for (const v of [a.deployment, c, dd]) {
        const pub = await new Vault(input, v, ctx).publishReferenceScripts(owner.wallet);
        await submit(provider, pub.built);
        withRefs[v.name] = { ...v, refs: pub.refs };
        if (v === a.deployment) {
          referenceScriptsLovelace = lovelaceAt(
            (await provider.fetchUTxOs(pub.built.txHash)).filter((u) => u.output.address === vaultA.referenceAddress),
          );
        }
      }

      // A refill through reference scripts costs less in network fee.
      const refRefill = await new Vault(input, withRefs["agent-a"]!, ctx).spend(agentA.wallet, 1n * ADA);
      await submit(provider, refRefill);
      const refillNetworkFeeWithRefs = refRefill.fee;

      const pairC = new Vault(input, withRefs["pair-c"]!, ctx);
      const pairD = new Vault(input, withRefs["pair-d"]!, ctx);
      const attackC = new Vault(attackInput, withRefs["pair-c"]!, ctx);
      const attackD = new Vault(attackInput, withRefs["pair-d"]!, ctx);

      // A transaction holds one validity interval: the second vault's spend
      // drops its own, which is the same (both are built from one `now`).
      const withoutValidity = (parts: PartEntry[]): PartEntry[] => {
        const flat: unknown[] = [];
        const walk = (x: unknown) => (Array.isArray(x) ? x.forEach(walk) : flat.push(x));
        walk(parts);
        return flat.filter((p) => (p as { kind?: string }).kind !== "validity") as PartEntry[];
      };

      // One fee output for two vaults: C and D spend together, one fee tagged C.
      const tNow = await chainTime(provider);
      await refused(
        "one fee output for two vaults",
        [attackC, attackD],
        async () => {
          const partsC = await attackC.spendParts(1n * ADA, { now: tNow });
          const partsD = withoutValidity(await attackD.spendParts(1n * ADA, { now: tNow })).slice(0, -1); // drop D's own fee output
          return attackBuilder().build([...partsC, ...partsD], { payer: agentA.wallet });
        },
        [agentA.wallet],
      );
      // Control: the same pair with a fee output each goes through.
      const tPair = await chainTime(provider);
      const both = await new TxBuilder({ network, provider }).build(
        [...(await pairC.spendParts(1n * ADA, { now: tPair })), ...withoutValidity(await pairD.spendParts(1n * ADA, { now: tPair }))],
        { payer: agentA.wallet },
      );
      await submit(provider, both);
      expect(await tagged(pairC.walletHash)).toHaveLength(1);
      expect(await tagged(pairD.walletHash)).toHaveLength(1);

      // Expired key: vault E's key expired; a spend valid past it is refused.
      const ePlan = e.deployment;
      await poll(() => chainTime(provider), (time) => time > ePlan.expiresAt, 180, 1000);
      const attackE = new Vault(attackInput, ePlan, ctx);
      const tE = await chainTime(provider);
      await refused(
        "expired key",
        [attackE],
        attackSpend(attackE, agentE.wallet, 1n * ADA, { now: tE, validUntil: tE + 15_000 }),
        [agentE.wallet],
      );

      // --- fleet freeze -------------------------------------------------------
      const freezeStart = Date.now();
      const freeze = await fleet.proposeFreeze();
      await submit(provider, freeze.built);
      await poll(() => chainTime(provider), (time) => time >= freeze.applyAfter, 120, 1000);
      await submit(provider, await fleet.applyPending());
      expect((await fleet.read()).frozen).toBe(true);
      await refused("frozen fleet", [attackB], attackSpend(attackB, agentB.wallet, 1n * ADA), [agentB.wallet]);
      const freezeToRefusalMs = Date.now() - freezeStart;

      const unfreeze = await fleet.proposeUnfreeze();
      await submit(provider, unfreeze.built);
      await poll(() => chainTime(provider), (time) => time >= unfreeze.applyAfter, 120, 1000);
      await submit(provider, await fleet.applyPending());
      expect((await fleet.read()).frozen).toBe(false);
      await submit(provider, await vaultB.spend(agentB.wallet, 1n * ADA));

      // --- fee values above the ceiling, then the owner closes --------------
      const bad = await protocol.proposeFee({ treasury: treasury.address, rateBps: 200, floor: 1_000_000n, tokenFloors: [] }, { unchecked: true });
      await submit(provider, bad.built);
      await poll(() => chainTime(provider), (time) => time >= bad.applyAfter, 120, 1000);
      await submit(provider, await protocol.applyFee());
      expect((await protocol.read()).current.rateBps).toBe(200);
      await refused("fee values above the ceiling", [attackB], attackSpend(attackB, agentB.wallet, 1n * ADA), [agentB.wallet]);

      // The owner can still close a vault and take everything back.
      const vaultABefore = (await vaultA.read())!;
      const ownerBefore = await provider.fetchAddressUTxOs(owner.address);
      const close = await vaultA.close(owner.wallet);
      await submit(provider, close);
      expect(await vaultA.read()).toBeNull();
      const ownerAfter = await provider.fetchAddressUTxOs(owner.address);
      // Vault funds plus the three stake deposits come back, less the network
      // fee, and so does the non-budget token.
      expect(lovelaceAt(ownerAfter)).toBe(lovelaceAt(ownerBefore) + vaultABefore.lovelace + 3n * BigInt(params.keyDeposit) - close.fee);
      expect(quantityAt(ownerAfter, otherUnit)).toBe(quantityAt(ownerBefore, otherUnit) + 5n);

      // On Yaci alone the amounts read, but who signed stays unknown: it keeps
      // neither the transaction bytes nor its required signers.
      const yaciOnly = trailRows("agent-a", await vaultHistory(vaultA, treasury.address));
      expect(yaciOnly.slice(0, 3).map((r) => [r.amount, r.signedBy, r.signedFrom])).toEqual([
        [(10n * ADA).toString(), "unknown", ""],
        [(5n * ADA).toString(), "unknown", ""],
        [(40n * ADA).toString(), "unknown", ""],
      ]);
      const readingBytes = (v: Vault, provider: YaciProvider = withBytes) => new Vault({ ...input, provider }, v.deployment, ctx);

      // The closed vault's disbursement trail still reads from the chain: its
      // first rows are the refill, the payment to the seller and the
      // co-signed refill made above, in that order, and the export says the
      // end of a closed vault's history is not checked.
      const trailA = await vaultHistory(readingBytes(vaultA), treasury.address);
      const rowsA = trailRows("agent-a", trailA);
      // Who signed comes from each transaction's own key witnesses.
      expect(rowsA.slice(0, 3).map((r) => [r.transaction, r.payee, r.amount, r.fee, r.signedBy])).toEqual([
        [refill.txHash, agentA.address, (10n * ADA).toString(), fee1.toString(), "agent"],
        [directPay.txHash, seller.address, (5n * ADA).toString(), fee2.toString(), "agent"],
        [bigRefill, agentA.address, (40n * ADA).toString(), fee3.toString(), "agent+owner"],
      ]);
      expect(rowsA.slice(0, 3).every((r) => r.signedFrom === "witnesses")).toBe(true);
      expect(rowsA[2]!.budgetUsed).toBe((10n * ADA + fee1 + 5n * ADA + fee2 + 40n * ADA + fee3).toString());
      expect(trailA.complete).toBe(false);
      expect(trailA.gaps).toEqual(["the vault is closed: the end of its history is not checked"]);
      expect(rowsA.every((r) => r.historyComplete === "no")).toBe(true);

      // An indexer that leaves out a middle link of the vault's chain (here
      // the payment to the seller): the read notices that the next link spends
      // an output it never saw, says the history is incomplete, and still
      // reads the later co-signed refill's amount from that output.
      const indexer = (omit: string[], failOn?: string) =>
        new Proxy(withBytes, {
          get(target, key, recv) {
            if (key === "fetchAddressTxs") {
              return async (address: string) => (await target.fetchAddressTxs(address)).filter((t) => !omit.includes(t.hash));
            }
            if (key === "fetchUTxOs" && failOn) {
              return async (hash: string, index?: number) => {
                if (hash === failOn) throw new Error("indexer unavailable");
                return target.fetchUTxOs(hash, index);
              };
            }
            const v = Reflect.get(target, key, recv);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      const gappyA = readingBytes(vaultA, indexer([directPay.txHash]));
      const trailGappy = await vaultHistory(gappyA, treasury.address);
      expect(trailGappy.complete).toBe(false);
      expect(trailGappy.gaps.some((g) => g.includes(`the history read skips the transaction that made ${directPay.txHash}#`))).toBe(true);
      const gappyRows = trailRows("agent-a", trailGappy);
      expect(gappyRows.map((r) => r.transaction).slice(0, 2)).toEqual([refill.txHash, bigRefill]);
      expect(gappyRows[1]!.amount).toBe((40n * ADA).toString());
      // Without the creation, the first link read is not anchored to the
      // vault's seed: the reading says so even though the later links connect.
      const noCreation = await vaultHistory(readingBytes(vaultA, indexer([a.built.txHash])), treasury.address);
      expect(noCreation.complete).toBe(false);
      expect(noCreation.gaps.some((g) => g.includes("is not the vault's creation"))).toBe(true);
      // A read that fails part-way returns what was read with a gap, rather
      // than failing the console's whole page.
      const failing = await vaultHistory(readingBytes(vaultA, indexer([], bigRefill)), treasury.address);
      expect(failing.complete).toBe(false);
      expect(failing.spends.map((x) => x.txHash)).toEqual([refill.txHash, directPay.txHash]);
      expect(failing.gaps.some((g) => g.includes("could not be read to the end: indexer unavailable"))).toBe(true);

      // Fixing the fee config brings agent spends back.
      const fix = await protocol.proposeFee({ treasury: treasury.address, ...FEE });
      await submit(provider, fix.built);
      await poll(() => chainTime(provider), (time) => time >= fix.applyAfter, 120, 1000);
      await submit(provider, await protocol.applyFee());
      await submit(provider, await vaultB.spend(agentB.wallet, 1n * ADA));

      // --- the owner changes a vault's limits (spec: Changing limits) --------
      // The rule instance is swapped in place: same address, NFT and funds, a
      // 3 ADA budget, a fresh period count, and a new agent key (agent P's).
      // The change needs the wallet script by reference, as vault-create leaves it.
      const pubB = await vaultB.publishReferenceScripts(owner.wallet);
      await submit(provider, pubB.built);
      const vaultBRefs = new Vault(input, { ...vaultB.deployment, refs: pubB.refs }, ctx);
      const bBefore = (await vaultB.read())!;
      const trailBBefore = await vaultHistory(readingBytes(vaultBRefs), treasury.address);
      expect(trailBBefore.complete).toBe(true);
      // Agent P's float pays the new key's spends' network fees.
      await topup(provider, agentP.address, "20");
      await expect(
        vaultBRefs.changeLimits(owner.wallet, { ...vaultBRefs.deployment, budget: { policyId, assetName: usdUnit.slice(56) } }),
      ).rejects.toThrow(/keeps the vault's budget asset/);
      const limited = await vaultBRefs.changeLimits(owner.wallet, {
        ...vaultBRefs.deployment,
        maxSpend: 3n * ADA,
        cosignAbove: 3n * ADA,
        agent: agentP.keyHash,
        float: agentP.address,
      });
      await submit(provider, limited.built);
      const vaultB2 = new Vault(input, limited.deployment, ctx);
      expect(vaultB2.address).toBe(vaultB.address);
      expect(vaultB2.ruleHash).not.toBe(vaultB.ruleHash);
      const b2 = (await vaultB2.read())!;
      expect(b2.lovelace).toBe(bBefore.lovelace);
      expect(b2.state).toEqual({ period: 0, accSpend: 0n });
      // 2.5 ADA plus its 1 ADA fee passes the new 3 ADA budget; the owner
      // signs too, so only the budget can refuse it.
      const attackB2 = new Vault(attackInput, limited.deployment, ctx);
      await refused("over the changed budget", [attackB2], attackSpend(attackB2, agentP.wallet, 25n * ADA / 10n), [agentP.wallet, owner.wallet]);
      await submit(provider, await vaultB2.spend(agentP.wallet, 1n * ADA));
      expect((await vaultB2.read())!.state.accSpend).toBe(1n * ADA + max(1_000_000n, taggedMin(vaultB2.walletHash, 1_000_000n)));
      // Across the limits change the trail keeps every earlier row as it was:
      // transaction, payee, amounts, budget used and who signed, each signer
      // named by the key in force at that spend (agent B's), and the spend
      // after it is agent P's.
      const trailBAfter = await vaultHistory(readingBytes(vaultB2), treasury.address);
      expect(trailBAfter.complete).toBe(true);
      const keep = (rows: ReturnType<typeof trailRows>) => rows.map((r) => [r.transaction, r.payee, r.amount, r.fee, r.budgetUsed, r.signedBy]);
      const before = trailRows("agent-b", trailBBefore);
      const after = trailRows("agent-b", trailBAfter);
      expect(keep(after.slice(0, before.length))).toEqual(keep(before));
      expect(before.some((r) => r.signedBy === "agent")).toBe(true);
      expect(after).toHaveLength(before.length + 1);
      expect(after.at(-1)!.signedBy).toBe("agent");
      expect(after.at(-1)!.payee).toBe(agentP.address);

      const measurements = {
        vaultOutputMinLovelace: vaultMinLovelace.toString(),
        stakeDepositsLovelace: stakeDeposits.toString(),
        referenceScriptsLovelace: referenceScriptsLovelace.toString(),
        refundableLovelacePerVault: (vaultMinLovelace + stakeDeposits + referenceScriptsLovelace).toString(),
        feeOutputLovelace: fee1.toString(),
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
