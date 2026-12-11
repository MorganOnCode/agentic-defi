import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { type BuiltTx, type MeshWallet, type NetworkInput, output, ScriptEvaluationError, type ScriptFailure, TxBuilder } from "@meshsdk/core";

import { AgentClient, cosignAndSubmit, floatHoldings, type PendingCosign } from "./agent.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { Drip, dripSummary, releasable } from "./drip.js";
import { DustLink, mintTestNight, refOf } from "./dust.js";
import { dustAddressText, formatNight } from "./dust-key.js";
import { trailFileName, trailFiles, vaultHistory } from "./history.js";
import { contextOf, type DeploymentRecord, fleetOf } from "./deployment.js";
import {
  type ChainProvider,
  createProvider,
  deploymentName,
  describeConnection,
  ensureAgentKey,
  loadAgentKeys,
  loadDeployment,
  loadEnv,
  newMnemonic,
  pendingPath,
  queueWriter,
  readPendingQueue,
  type NodeEnv,
  resolveNetwork,
  updateDeployment,
  secret,
  waitForTx,
  walletFromMnemonic,
} from "./node.js";
import {
  ADA_BUDGET,
  assertFeeConfigValid,
  chainTime,
  budgetLeft,
  type ChainInput,
  feeConfigToData,
  Fleet,
  fleetConfigData,
  launchSettingsInstance,
  lossLimit,
  planVault,
  ProtocolFee,
  Vault,
  type VaultDeployment,
} from "./vault.js";

// The operator's command line for the agent vault (devex-hackathon). Run it
// through `just -f off-chain/Justfile <recipe>`; see the README for the flow.
//
// Keys: OWNER_MNEMONIC (the operator), PROTOCOL_MNEMONIC (the protocol's fee
// Settings key; defaults to the owner's on a test network), both from the
// git-ignored off-chain/.env.local. Each agent's key is made by vault-create
// and kept in the git-ignored off-chain/.agent-keys.json.

const ADA = 1_000_000n;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Ctx = {
  env: NodeEnv;
  provider: ChainProvider;
  network: NetworkInput;
  input: ChainInput;
};

async function context(): Promise<Ctx> {
  const env = loadEnv();
  const provider = createProvider(env.provider);
  const network = await resolveNetwork(env, provider);
  return { env, provider, network, input: { provider, network } };
}

const ada = (lovelace: bigint) => `${(Number(lovelace) / 1e6).toFixed(6).replace(/\.?0+$/, "")} ADA`;
const toLovelace = (adaText: string) => BigInt(Math.round(Number(adaText) * 1e6));

/** An amount of a vault's budget asset as people write it: ADA, or token units. */
function toBudget(v: VaultDeployment, text: string): bigint {
  return v.budget.policyId === "" ? toLovelace(text) : BigInt(text);
}

/** A quantity of a vault's budget asset for people: ADA, or token units with the asset name. */
function showBudget(v: VaultDeployment, quantity: bigint): string {
  return v.budget.policyId === "" ? ada(quantity) : `${quantity} ${Buffer.from(v.budget.assetName, "hex").toString("utf-8") || v.budget.policyId.slice(0, 8)}`;
}

function record(c: Ctx): DeploymentRecord {
  const name = deploymentName(c.env);
  const d = loadDeployment(name);
  if (!d) throw new Error(`No deployment for ${name} yet: run protocol-init and fleet-init first`);
  return d;
}

/**
 * Log a confirmed transaction in the record as it is on disk now, after
 * `change` (if any) applies this command's own update to it: never a save of
 * the copy loaded at the start, which another command may have changed since.
 */
function logTx(d: DeploymentRecord, label: string, txHash: string, change: (current: DeploymentRecord) => void = () => {}): void {
  const saved = updateDeployment(d.network, (current) => {
    const next = current ?? d;
    change(next);
    next.txs.push({ label, txHash, at: new Date().toISOString() });
    return next;
  });
  Object.assign(d, saved);
  console.log(`  ${label}: ${txHash}`);
}

async function ownerWallet(c: Ctx): Promise<MeshWallet> {
  return walletFromMnemonic(c.provider, c.env.networkId, secret("OWNER_MNEMONIC"));
}

async function protocolWallet(c: Ctx): Promise<MeshWallet> {
  const m = (process.env.PROTOCOL_MNEMONIC ?? "").trim() || secret("OWNER_MNEMONIC");
  return walletFromMnemonic(c.provider, c.env.networkId, m);
}

async function agentWallet(c: Ctx, name: string): Promise<MeshWallet> {
  const m = loadAgentKeys()[name];
  if (!m) throw new Error(`No key for agent ${name} in ${process.cwd()}/.agent-keys.json`);
  return walletFromMnemonic(c.provider, c.env.networkId, m);
}

function vaultOf(c: Ctx, d: DeploymentRecord, name: string): Vault {
  const v = d.vaults.find((x) => x.name === name);
  if (!v) throw new Error(`No vault named ${name}; known: ${d.vaults.map((x) => x.name).join(", ") || "none"}`);
  return new Vault(c.input, v, contextOf(d));
}

async function send(c: Ctx, built: BuiltTx, address?: string): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(c.provider, built.txHash, address);
  return built.txHash;
}

/**
 * Log a transaction already on chain without letting a failed local write
 * stop the steps after it: the failure is reported and the command exits
 * non-zero at the end.
 */
function logConfirmed(d: DeploymentRecord, label: string, txHash: string): void {
  try {
    logTx(d, label, txHash);
  } catch (e) {
    console.error(`  ${label}: ${txHash} is on chain but not logged: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}

/**
 * Propose a Settings change, wait out its window, apply it. The apply depends
 * only on the proposal on chain, never on the local log, so a freeze goes
 * through even when the record cannot be written.
 */
async function proposeAndApply<P extends { built: BuiltTx; applyAfter: number }>(
  c: Ctx,
  d: DeploymentRecord,
  label: string,
  propose: () => Promise<P>,
  apply: (proposed: P) => Promise<BuiltTx>,
): Promise<void> {
  const p = await propose();
  logConfirmed(d, `${label} (propose)`, await send(c, p.built));
  process.stdout.write(`  waiting until ${new Date(p.applyAfter).toISOString()} to apply`);
  while ((await chainTime(c.provider)) < p.applyAfter) {
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, 5000));
  }
  console.log("");
  logConfirmed(d, `${label} (apply)`, await send(c, await apply(p)));
}

// ------------------------------------------------------------ commands

const commands: Record<string, (c: Ctx, args: string[]) => Promise<void>> = {
  async wallets(c) {
    console.log(`Network: ${describeConnection(c.env)}`);
    for (const [label, w] of [["owner", await ownerWallet(c)], ["protocol", await protocolWallet(c)]] as const) {
      const addr = await w.getChangeAddress();
      const utxos = await c.provider.fetchAddressUTxOs(addr);
      const lovelace = utxos.flatMap((u) => u.output.amount).filter((a) => a.unit === "lovelace").reduce((s, a) => s + BigInt(a.quantity), 0n);
      console.log(`  ${label}: ${addr} (${ada(lovelace)})`);
    }
    for (const name of Object.keys(loadAgentKeys())) {
      console.log(`  agent ${name}: ${await (await agentWallet(c, name)).getChangeAddress()}`);
    }
  },

  /** fund-protocol <ada>: the owner sends ADA to the protocol's wallet, which pays for its Settings. */
  async "fund-protocol"(c, [amount]) {
    if (!amount) throw new Error("usage: fund-protocol <ada>");
    const to = await (await protocolWallet(c)).getChangeAddress();
    const owner = await ownerWallet(c);
    if (to === (await owner.getChangeAddress())) return console.log("The protocol uses the owner's wallet; nothing to send.");
    const built = await new TxBuilder({ network: c.network, provider: c.provider }).build(
      [output({ address: to, value: [{ unit: "lovelace", quantity: toLovelace(amount).toString() }] })],
      { payer: owner },
    );
    console.log(`  ${ada(toLovelace(amount))} to the protocol wallet: ${await send(c, built, to)}`);
  },

  /** protocol-init <rateBps> <floorLovelace> [applyDelayMs] [treasury] */
  async "protocol-init"(c, [rate = "50", floor = "1000000", delay = String(DAY), treasuryArg]) {
    const name = deploymentName(c.env);
    if (loadDeployment(name)) {
      // Every vault is bound to this fee instance and fleet; replacing them
      // would leave the record unable to find its vaults.
      throw new Error(`deployments/${name}.json already exists; move it away to start a new deployment`);
    }
    const w = await protocolWallet(c);
    const treasury = treasuryArg ?? (await w.getChangeAddress());
    const fee = { treasury, rateBps: Number(rate), floor: BigInt(floor), tokenFloors: [] };
    // The same check fee-propose runs: a launch the rule would refuse to read
    // would stop every refill.
    assertFeeConfigValid(fee);
    const { built, deployment } = await launchSettingsInstance({
      ...c.input,
      wallet: w,
      current: feeConfigToData(fee),
      applyDelay: Number(delay),
    });
    const d: DeploymentRecord = { network: name, protocol: { ...deployment, treasury }, vaults: [], txs: [] };
    const hash = await send(c, built);
    logTx(d, "protocol fee Settings launched", hash, (current) => {
      if (current !== d) throw new Error(`deployments/${name}.json was created meanwhile; this launch (${hash}) is not recorded`);
    });
    console.log(`Fee: ${fee.rateBps} bps, floor ${ada(fee.floor)}, to ${treasury}; changes wait ${Number(delay) / HOUR} h`);
  },

  async "fleet-init"(c) {
    const d = record(c);
    if (d.fleet) throw new Error("This deployment already has a fleet; its vaults read it");
    const w = await ownerWallet(c);
    const { built, deployment } = await launchSettingsInstance({
      ...c.input,
      wallet: w,
      current: fleetConfigData(d.vaults.map((v) => v.agent)),
      applyDelay: 0,
    });
    const hash = await send(c, built);
    logTx(d, "fleet Settings launched", hash, (current) => {
      if (current.fleet) throw new Error(`A fleet was recorded meanwhile; this launch (${hash}) is not recorded`);
      current.fleet = deployment;
    });
  },

  /**
   * vault-create <name> <budgetAda> <periodHours> <cosignAboveAda> <expiryDays> <depositAda> [seller...]
   */
  async "vault-create"(c, [name, budget, periodH, cosign, expiryD, deposit, ...sellers]) {
    if (!name || !deposit) throw new Error("usage: vault-create <name> <budgetAda> <periodHours> <cosignAboveAda> <expiryDays> <depositAda> [seller...]");
    const d = record(c);
    if (d.vaults.some((v) => v.name === name)) throw new Error(`Vault ${name} exists`);
    ensureAgentKey(name, newMnemonic);
    const agent = await agentWallet(c, name);
    const float = await agent.getChangeAddress();
    const { deserializeAddress } = await import("@meshsdk/core");
    const now = await chainTime(c.provider);
    const owner = await ownerWallet(c);

    const agentKey = deserializeAddress(float).pubKeyHash;

    // The agent joins the fleet before its vault can spend. Joining sets the
    // fleet running, so it is refused while the fleet is frozen or a change
    // (a freeze among them) is pending: only unfreeze resumes the agents.
    const fleet = new Fleet({ ...c.input, wallet: owner }, fleetOf(d));
    const add = await fleet.proposeAddMember(agentKey);
    if (add) await proposeAndApply(c, d, `fleet adds agent ${name}`, async () => add, (p) => fleet.applyPending(undefined, p.value));

    // The seed is chosen now: the fleet transactions above spent the owner's UTxOs.
    const plan = await planVault({ ...c.input, ownerWallet: owner }, {
      name,
      agent: agentKey,
      float,
      expiresAt: now + Number(expiryD) * DAY,
      budget: ADA_BUDGET,
      interval: Number(periodH) * HOUR,
      maxSpend: toLovelace(budget!),
      cosignAbove: toLovelace(cosign!),
      sellers,
      treasury: d.protocol.treasury,
      maxTxFee: 3n * ADA,
    });

    const vault = new Vault(c.input, plan, contextOf(d));
    const built = await vault.create(owner, [{ unit: "lovelace", quantity: toLovelace(deposit).toString() }], 5n * ADA);
    logTx(d, `vault ${name} created`, await send(c, built, vault.address), (current) => {
      if (current.vaults.some((v) => v.name === name)) throw new Error(`A vault named ${name} was recorded meanwhile; this one (${vault.address}) is not`);
      current.vaults.push(plan);
    });

    const refs = await vault.publishReferenceScripts(owner);
    logTx(d, `vault ${name} reference scripts`, await send(c, refs.built), (current) => {
      current.vaults = current.vaults.map((v) => (v.name === name ? { ...v, refs: refs.refs } : v));
    });
    console.log(`Vault ${name}: ${vault.address}\n  agent float: ${float}\n  policy (wallet NFT): ${vault.walletHash}`);
  },

  /**
   * vault-limits <name> <budget> <cosignAbove> [expiryDays]: change a vault's
   * limits (budget per period and co-sign amount in its budget asset, and
   * optionally a new key expiry from now). Owner only; the address and funds
   * stay, and the new rule starts a fresh period count.
   */
  async "vault-limits"(c, [name, budget, cosign, expiryD]) {
    if (!name || !budget || !cosign) throw new Error("usage: vault-limits <name> <budget> <cosignAbove> [expiryDays]");
    const d = record(c);
    const vault = vaultOf(c, d, name);
    const old = vault.deployment;
    const next: VaultDeployment = {
      ...old,
      maxSpend: toBudget(old, budget),
      cosignAbove: toBudget(old, cosign),
      expiresAt: expiryD ? (await chainTime(c.provider)) + Number(expiryD) * DAY : old.expiresAt,
    };
    const { built, deployment } = await vault.changeLimits(await ownerWallet(c), next);
    const hash = await send(c, built, vault.address);
    logTx(d, `vault ${name} limits changed`, hash, (current) => {
      current.vaults = current.vaults.map((v) => (v.name === name ? deployment : v));
    });
    console.log(`Vault ${name}: ${showBudget(next, next.maxSpend)} a period, co-sign above ${showBudget(next, next.cosignAbove)}, key until ${new Date(next.expiresAt).toISOString()}`);
  },

  /**
   * trail <name> [dir]: the vault's disbursement trail, every confirmed
   * disbursement from the vault read from the chain, written as CSV and JSON
   * (default directory: trails/<network>). A refill names the float as its
   * payee; what the agent later buys from the float is not in the vault's
   * trail. The JSON says whether the reading could be checked as complete.
   */
  async trail(c, [name, dir]) {
    if (!name) throw new Error("usage: trail <name> [dir]");
    const d = record(c);
    const vault = vaultOf(c, d, name);
    const history = await vaultHistory(vault, d.protocol.treasury);
    const files = trailFiles(name, history);
    const out = dir ?? `trails/${deploymentName(c.env)}`;
    const file = `${out}/${trailFileName(name)}`;
    mkdirSync(out, { recursive: true });
    writeFileSync(`${file}.json`, files.json);
    if (files.csv === undefined) {
      rmSync(`${file}.csv`, { force: true });
      console.log(`No disbursement of ${name} read, and the reading is not complete: only ${file}.json is written`);
    } else {
      writeFileSync(`${file}.csv`, files.csv);
      console.log(`${history.spends.length} disbursement(s) of ${name} written to ${file}.csv and .json`);
    }
    if (!history.complete) console.log(`Not checked as complete:\n  ${history.gaps.join("\n  ")}`);
  },

  async status(c) {
    console.log(`Network: ${describeConnection(c.env)}`);
    console.log(`Blueprint bundled: ${hasBundledBlueprint()}`);
    const d = loadDeployment(deploymentName(c.env));
    if (!d) return console.log("No deployment yet.");
    const protocol = new ProtocolFee(c.input, d.protocol);
    const fee = await protocol.read();
    console.log(`Protocol fee: ${fee.current.rateBps} bps, floor ${ada(fee.current.floor)}, treasury ${fee.current.treasury}`);
    if (fee.pending) console.log(`  pending: ${fee.pending.value.rateBps} bps from ${new Date(fee.pending.applyAfter).toISOString()}`);
    if (!d.fleet) return console.log("Fleet: not created yet (fleet-init)");
    const fleet = await new Fleet(c.input, d.fleet).read();
    console.log(`Fleet: ${fleet.members.length} agents, ${fleet.frozen ? "FROZEN" : "running"}`);
    const now = await chainTime(c.provider);
    for (const v of d.vaults) {
      const vault = new Vault(c.input, v, contextOf(d));
      const s = await vault.read();
      if (!s) {
        console.log(`  ${v.name}: closed`);
        continue;
      }
      const float = await floatHoldings(vault);
      const show = (q: bigint) => showBudget(v, q);
      console.log(
        `  ${v.name}: vault ${show(s.balance)}, budget left ${show(budgetLeft(v, s.state, now))} of ${show(v.maxSpend)} per ${v.interval / HOUR} h, ` +
          `float ${show(float.budget)}${v.budget.policyId === "" ? "" : ` and ${ada(float.lovelace)}`}, ` +
          `loss limit ${show(lossLimit(v, s.state, now, float.budget))}, key expires ${new Date(v.expiresAt).toISOString()}`,
      );
    }
  },

  /** refill <name> <ada>: the agent refills its float (queues a co-sign above the limit). */
  async refill(c, [name, amount]) {
    const d = record(c);
    const vault = vaultOf(c, d, name!);
    const client = new AgentClient(vault, await agentWallet(c, name!), { onCosign: queueWriter(d) });
    const r = await client.requestRefill(toBudget(vault.deployment, amount!));
    if (r.status === "needs-cosign") {
      console.log(`Above the co-sign amount: waiting for the owner (just cosign ${r.pending.id})`);
      return;
    }
    await waitForTx(c.provider, r.txHash);
    logTx(d, `agent ${name} refill ${showBudget(vault.deployment, r.amount)}`, r.txHash);
  },

  /** pay <name> <to> <amount>: pay a seller from the agent's float (refilling it first if short). */
  async pay(c, [name, to, amount]) {
    const d = record(c);
    const vault = vaultOf(c, d, name!);
    const client = new AgentClient(vault, await agentWallet(c, name!), { onCosign: queueWriter(d) });
    const r = await client.pay(to!, toBudget(vault.deployment, amount!), (h) => waitForTx(c.provider, h));
    if (r.status === "needs-cosign") {
      console.log(`The float is short and its refill needs the owner: just cosign ${r.pending.id}, then pay again`);
      return;
    }
    if (r.refill?.status === "submitted") logTx(d, `agent ${name} refill (automatic)`, r.refill.txHash);
    await waitForTx(c.provider, r.txHash);
    logTx(d, `agent ${name} paid ${showBudget(vault.deployment, toBudget(vault.deployment, amount!))} from the float`, r.txHash);
  },

  async pending(c) {
    const d = record(c);
    const rows = readPendingQueue(d);
    if (rows.length === 0) return console.log("No refills waiting for a co-sign.");
    const now = await chainTime(c.provider);
    // Each row is listed by its file name, the id `cosign` takes; a file that
    // cannot be read, or names another transaction, is marked on its own row.
    for (const { id, request: p, problem } of rows) {
      if (!p) {
        console.log(`  ${id}: ${problem}; do not co-sign it`);
        continue;
      }
      const v = d.vaults.find((x) => x.name === p.vault);
      const amount = v ? showBudget(v, BigInt(p.amount)) : `${p.amount} ${p.unit}`;
      const state = now >= p.validUntil ? "EXPIRED (the agent must ask again)" : `valid until ${new Date(p.validUntil).toISOString()}`;
      console.log(`  ${id}: ${p.vault} refill ${amount} plus fee ${p.fee}, ${state}`);
    }
  },

  /** cosign <id>: the owner signs a waiting refill and submits it. */
  async cosign(c, [id]) {
    const d = record(c);
    const path = pendingPath(d, id ?? "");
    const p = JSON.parse(readFileSync(path, "utf-8")) as PendingCosign;
    const hash = await cosignAndSubmit(await ownerWallet(c), vaultOf(c, d, p.vault), p, id!);
    await waitForTx(c.provider, hash);
    rmSync(path);
    logTx(d, `owner co-signed refill ${p.id}`, hash);
  },

  async freeze(c) {
    const d = record(c);
    const start = Date.now();
    const fleet = new Fleet({ ...c.input, wallet: await ownerWallet(c) }, fleetOf(d));
    await proposeAndApply(c, d, "fleet frozen", () => fleet.proposeFreeze(), (p) => fleet.applyPending(undefined, p.value));
    console.log(`Frozen: every agent spend now fails (${((Date.now() - start) / 1000).toFixed(0)} s from the command).`);
  },

  async unfreeze(c) {
    const d = record(c);
    const fleet = new Fleet({ ...c.input, wallet: await ownerWallet(c) }, fleetOf(d));
    await proposeAndApply(c, d, "fleet unfrozen", () => fleet.proposeUnfreeze(), (p) => fleet.applyPending(undefined, p.value));
  },

  async close(c, [name]) {
    const d = record(c);
    const vault = vaultOf(c, d, name!);
    logTx(d, `vault ${name} closed by the owner`, await send(c, await vault.close(await ownerWallet(c))));
  },

  /** drip-init <name>: register the vault's drip forwarder, once, before its first lock. */
  async "drip-init"(c, [name]) {
    if (!name) throw new Error("usage: drip-init <name>");
    const d = record(c);
    const drip = new Drip(c.input, vaultOf(c, d, name));
    logTx(d, `drip forwarder for ${name} registered (${drip.hash})`, await send(c, await drip.register(await ownerWallet(c))));
  },

  /** drip-lock <name> <ada> <days>: the owner locks ADA to vest into the vault over <days>. */
  async "drip-lock"(c, [name, amount, days]) {
    if (!name || !amount || !days) throw new Error("usage: drip-lock <name> <ada> <days>");
    const d = record(c);
    const vault = vaultOf(c, d, name);
    const start = await chainTime(c.provider);
    const end = start + Math.round(Number(days) * DAY);
    // The owner can take back what is left a day after the end, for a vault
    // closed before its drip ran out.
    const built = await new Drip(c.input, vault).lock(await ownerWallet(c), toLovelace(amount), start, end, end + DAY, vault.deployment.owner);
    logTx(d, `drip of ${ada(toLovelace(amount))} into ${name} until ${new Date(end).toISOString()}`, await send(c, built));
  },

  /** drip-crank <name>: move what has vested into the vault. Any wallet may; this uses the protocol's. */
  async "drip-crank"(c, [name]) {
    if (!name) throw new Error("usage: drip-crank <name>");
    const d = record(c);
    const vault = vaultOf(c, d, name);
    const { built, amount } = await new Drip(c.input, vault).crank(await protocolWallet(c));
    logTx(d, `drip cranked ${ada(amount)} into ${name}`, await send(c, built, vault.address));
  },

  /** drip-status <name>: the vault's active drip locks, the same figures as the console's drip panel. */
  async "drip-status"(c, [name]) {
    if (!name) throw new Error("usage: drip-status <name>");
    const drip = new Drip(c.input, vaultOf(c, record(c), name));
    const now = await chainTime(c.provider);
    const locks = await drip.locks();
    if (locks.length === 0) {
      return console.log(`No active drip lock names ${name}'s forwarder (${drip.hash}). Forwarded so far: unknown from current locks.`);
    }
    const s = dripSummary(locks, now);
    console.log(
      `Active locks: ${s.locks}, holding ${ada(s.locked)}; forwarded so far: unknown from current locks.\n` +
        `Vested and ready: ${ada(s.ready)} (the next crank moves ${ada(s.nextCrank)}); not yet releasable: ${ada(s.waiting)}, until ${new Date(s.lastEnd).toISOString()}.`,
    );
    for (const l of locks) {
      console.log(
        `  ${l.utxo.input.txHash}#${l.utxo.input.outputIndex}: ${ada(l.total)} scheduled from ${new Date(l.datum.startTime).toISOString()} to ${new Date(l.datum.endTime).toISOString()}; ` +
          `still locked ${ada(l.locked)}, releasable now ${ada(releasable(l, now))}`,
      );
    }
  },

  /** dust-init <name>: register the vault's DUST link script, once, before its first link. */
  async "dust-init"(c, [name]) {
    if (!name) throw new Error("usage: dust-init <name>");
    const d = record(c);
    const link = new DustLink(c.input, vaultOf(c, d, name));
    logTx(d, `DUST link for ${name} registered (${link.hash}); its NIGHT address is ${link.nightAddress}`, await send(c, await link.register(await ownerWallet(c))));
  },

  /** dust-mint <stars>: mint test cNIGHT, in Stars, to the owner from Midnight's open test policy; preprod only. */
  async "dust-mint"(c, [stars]) {
    if (!stars || !/^[0-9]+$/.test(stars)) throw new Error("usage: dust-mint <stars>  (1,000,000 Stars = 1 NIGHT)");
    const d = record(c);
    logTx(d, `${formatNight(BigInt(stars))} (${stars} Stars) of test cNIGHT minted to the owner`, await send(c, await mintTestNight(c.input, await ownerWallet(c), BigInt(stars))));
  },

  /** dust-night <name> <stars>: the owner sends test cNIGHT, in Stars (1,000,000 per NIGHT), to the vault's NIGHT address. */
  async "dust-night"(c, [name, stars]) {
    if (!name || !stars || !/^[0-9]+$/.test(stars)) throw new Error("usage: dust-night <name> <stars>  (1,000,000 Stars = 1 NIGHT)");
    const d = record(c);
    const link = new DustLink(c.input, vaultOf(c, d, name));
    logTx(d, `${formatNight(BigInt(stars))} (${stars} Stars) sent to ${name}'s NIGHT address`, await send(c, await link.depositNight(await ownerWallet(c), BigInt(stars))));
  },

  /** dust-link <name> <dustAddress> [batch]: link the vault's NIGHT to the agent's Midnight DUST address (mn_dust_preprod1... or hex). */
  async "dust-link"(c, [name, dust, batch]) {
    if (!name || !dust) throw new Error("usage: dust-link <name> <dustAddress> [batch]");
    const d = record(c);
    const link = new DustLink(c.input, vaultOf(c, d, name));
    const r = await link.link(await ownerWallet(c), dust, batchOf(batch));
    logTx(d, `${name}'s NIGHT linked to DUST address ${dust}`, await send(c, r.built));
    await reportRotation(link, r, name, "new");
  },

  /** dust-move <name> <dustAddress> [batch]: move the link to another DUST address. */
  async "dust-move"(c, [name, dust, batch]) {
    if (!name || !dust) throw new Error("usage: dust-move <name> <dustAddress> [batch]");
    const d = record(c);
    const link = new DustLink(c.input, vaultOf(c, d, name));
    const r = await link.move(await ownerWallet(c), dust, batchOf(batch));
    logTx(d, `${name}'s DUST link moved to ${dust}`, await send(c, r.built));
    await reportRotation(link, r, name, "new");
  },

  /**
   * dust-rotate <name> [batch] [txHash#index...]: re-create NIGHT outputs made
   * before the current link so they generate for it, or exactly the named ones.
   */
  async "dust-rotate"(c, [name, batch, ...refs]) {
    if (!name) throw new Error("usage: dust-rotate <name> [batch] [txHash#index...]");
    const d = record(c);
    const link = new DustLink(c.input, vaultOf(c, d, name));
    const r = await link.rotate(await ownerWallet(c), batchOf(batch), refs);
    logTx(d, `${r.rotated} NIGHT output(s) of ${name} rotated under the current link`, await send(c, r.built));
    await reportRotation(link, r, name, "current");
  },

  /**
   * dust-remove <name> [txHash#index] [batch]: remove the link entry (one of
   * several, by reference); allowed while frozen. Ending a conflict also
   * re-creates the NIGHT made during it.
   */
  async "dust-remove"(c, [name, ref, batch]) {
    if (!name) throw new Error("usage: dust-remove <name> [txHash#index] [batch]");
    const d = record(c);
    const link = new DustLink(c.input, vaultOf(c, d, name));
    const r = await link.remove(await ownerWallet(c), ref || undefined, {}, batchOf(batch));
    logTx(d, `${name}'s DUST link entry removed`, await send(c, r.built));
    const s = await link.status();
    if (s.linked.length === 1 && (r.rotated > 0 || r.pending > 0)) {
      console.log(`NIGHT made during the conflict had no single recipient on Midnight; ${r.rotated} output(s) re-created under the remaining link.`);
      if (r.pending > 0) await reportRotation(link, r, name, "current");
    } else if (s.night.length > 0 || s.hashOnly.outputs > 0) {
      console.log(
        `The NIGHT here (${s.night.length} output(s)) keeps generating for the DUST address it was created under until taken back: ` +
          `just dust-take ${name} until nothing is left, to finish the cut.`,
      );
    }
  },

  /** dust-take <name> [batch]: the owner takes NIGHT back, at most [batch] (default 10) outputs per run. */
  async "dust-take"(c, [name, batch]) {
    if (!name) throw new Error("usage: dust-take <name> [batch]");
    const d = record(c);
    const link = new DustLink(c.input, vaultOf(c, d, name));
    const { built, taken, left, hashOnly } = await link.takeNight(await ownerWallet(c), batchOf(batch));
    logTx(d, `${taken} output(s) taken back from ${name}'s NIGHT address`, await send(c, built));
    if (left > 0) console.log(`${left} more output(s) there: run dust-take again (a smaller batch if a transaction is too large)`);
    if (hashOnly > 0) console.log(`${hashOnly} output(s) locked with only a datum hash stay there: this client cannot spend them, and their NIGHT keeps generating.`);
  },

  /** dust-status <name>: the NIGHT the link holds and the entries naming it. */
  async "dust-status"(c, [name]) {
    if (!name) throw new Error("usage: dust-status <name>");
    const link = new DustLink(c.input, vaultOf(c, record(c), name));
    const s = await link.status();
    console.log(`DUST link ${link.hash}\nNIGHT address: ${s.nightAddress}`);
    console.log(`  ${formatNight(s.stars)} (${s.stars} Stars of ${link.nightUnit}) in ${s.night.length} output(s)${s.otherOutputs > 0 ? `; ${s.otherOutputs} other output(s) without NIGHT` : ""}`);
    if (s.hashOnly.outputs > 0) {
      console.log(`  Also ${formatNight(s.hashOnly.stars)} in ${s.hashOnly.outputs} output(s) locked with only a datum hash: this client cannot spend or rotate them.`);
    }
    console.log("  This reads Cardano only; Midnight's own registration is read on Midnight.");
    if (s.linked.length === 0) {
      console.log("Not linked: no entry with the mapping's auth token names this link.");
      if (s.night.length > 0) console.log("  NIGHT created under an earlier link still generates for it until taken back (dust-take).");
    } else if (s.linked.length === 1) {
      console.log(`Linked to DUST address ${dustAddressText(s.linked[0]!.dustAddress)} (${refOf(s.linked[0]!)})`);
      console.log(
        s.pending === 0
          ? "  Every NIGHT output was created under this link."
          : `  ${s.pending} NIGHT output(s) were created before this link and still generate for an earlier address (or none): just dust-rotate ${name}`,
      );
    } else {
      console.log(`Conflict: ${s.linked.length} entries name this link, so Midnight ignores it until all but one are removed:`);
      for (const e of s.linked) console.log(`  ${refOf(e)} -> ${dustAddressText(e.dustAddress)}  (just dust-remove ${name} ${refOf(e)})`);
    }
    for (const e of s.stray) console.log(`  Also names it, without the auth token, so Midnight ignores it: ${refOf(e)}`);
  },

  /** fee-propose <rateBps> <floorLovelace>: the protocol proposes a new fee. */
  async "fee-propose"(c, [rate, floor]) {
    const d = record(c);
    const protocol = new ProtocolFee({ ...c.input, wallet: await protocolWallet(c) }, d.protocol);
    // Token floors stay as they are; this command changes the rate and the ADA floor.
    const { current } = await protocol.read();
    const p = await protocol.proposeFee({ ...current, rateBps: Number(rate), floor: BigInt(floor!) });
    logTx(d, `fee change proposed (${rate} bps)`, await send(c, p.built));
    console.log(`Applies from ${new Date(p.applyAfter).toISOString()} (just fee-apply)`);
  },

  async "fee-apply"(c) {
    const d = record(c);
    const protocol = new ProtocolFee({ ...c.input, wallet: await protocolWallet(c) }, d.protocol);
    logTx(d, "fee change applied", await send(c, await protocol.applyFee()));
  },

  /**
   * try <name> <amount> [expired]: build a refill without submitting and show
   * whether the on-chain rules accept it (the demo of refusals). Only a script
   * failing in evaluation counts as a refusal; any other error means the rules
   * were never run, and says so.
   */
  async try(c, [name, amount, flag]) {
    const d = record(c);
    const vault = vaultOf(c, d, name!);
    const now = await chainTime(c.provider);
    const opts = flag === "expired" ? { validUntil: vault.deployment.expiresAt + HOUR } : {};
    try {
      const built = await vault.spend(await agentWallet(c, name!), toBudget(vault.deployment, amount!), opts);
      console.log(`Accepted by every script (not submitted). Network fee ${ada(built.fee)}.`);
    } catch (err) {
      const e = err as Error & { code?: string; cause?: unknown; details?: { failures?: ScriptFailure[] } };
      const detail = [e.message, e.cause instanceof Error ? e.cause.message : String(e.cause ?? "")].join("\n");
      // A refusal is a script that ran and failed, as Mesh reports it; any
      // other error (no UTxO, a provider fault) means no rule was checked.
      const failures = ScriptEvaluationError.is(err)
        ? err.failures
        : e.code === "EVALUATION_FAILED"
          ? (e.details?.failures ?? [])
          : [];
      if (failures.length > 0) {
        const lines = failures.map((f) => `${f.tag} ${f.index}: ${f.message} ${f.logs.join(" | ")}`.trim());
        console.log(`Refused by the on-chain rules at ${new Date(now).toISOString()}:\n  ${lines.slice(0, 8).join("\n  ")}`);
      } else {
        console.log(`Not checked: the transaction could not be built or evaluated (${e.code ?? "error"}), so no rule ran:\n  ${detail.split("\n").slice(0, 4).join("\n  ")}`);
        process.exitCode = 2;
      }
    }
  },
};

/** A batch size argument: a positive whole number of outputs, or the default. */
function batchOf(arg: string | undefined): { maxInputs?: number } {
  // A recipe passes an omitted optional argument as "".
  if (arg === undefined || arg === "") return {};
  if (!/^[1-9][0-9]*$/.test(arg)) throw new Error(`A batch is a positive whole number of outputs; got "${arg}"`);
  return { maxInputs: Number(arg) };
}

/**
 * Say how far the NIGHT was re-created under the link on Cardano, and what is
 * left. It reports Cardano only: whether Midnight registered the link and
 * credits DUST is read on Midnight, never inferred here.
 */
async function reportRotation(link: DustLink, r: { rotated: number; pending: number; left?: string[] }, name: string, which: "new" | "current"): Promise<void> {
  const hashOnly = (await link.holdings()).hashOnly.length;
  if (r.pending === 0) {
    console.log(`On Cardano, every NIGHT output this client can spend now names the ${which} DUST address (${r.rotated} re-created). Midnight's own registration is not read here.`);
  } else {
    const next = r.left && r.left.length > 0 ? `just dust-rotate ${name} "" ${r.left.join(" ")}` : `just dust-rotate ${name}`;
    console.log(`Partial: ${r.rotated} output(s) re-created; ${r.pending} more were created under an earlier link (or none). Run ${next} until none are left.`);
  }
  if (hashOnly > 0) {
    console.log(`${hashOnly} output(s) here are locked with only a datum hash: this client cannot spend them, so their NIGHT keeps its earlier recipient.`);
  }
}

async function main(): Promise<void> {
  const [cmd = "status", ...args] = process.argv.slice(2);
  const run = commands[cmd];
  if (!run) {
    console.log(`Commands: ${Object.keys(commands).join(", ")}`);
    process.exit(1);
  }
  await run(await context(), args);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
