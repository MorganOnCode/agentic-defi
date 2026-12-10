import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import type { BuiltTx, MeshWallet, NetworkInput } from "@meshsdk/core";

import { AgentClient, cosignAndSubmit, type PendingCosign } from "./agent.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { contextOf, type DeploymentRecord } from "./deployment.js";
import {
  type ChainProvider,
  createProvider,
  describeProvider,
  loadAgentKeys,
  loadDeployment,
  loadEnv,
  newMnemonic,
  type NodeEnv,
  resolveNetwork,
  saveAgentKeys,
  saveDeployment,
  secret,
  waitForTx,
  walletFromMnemonic,
} from "./node.js";
import {
  ADA_BUDGET,
  chainTime,
  type ChainInput,
  feeConfigToData,
  Fleet,
  fleetConfigData,
  launchSettingsInstance,
  lossLimit,
  planVault,
  ProtocolFee,
  Vault,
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
const PENDING_DIR = "pending";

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

function record(c: Ctx): DeploymentRecord {
  const d = loadDeployment(c.env.network);
  if (!d) throw new Error(`No deployment for ${c.env.network} yet: run protocol-init and fleet-init first`);
  return d;
}

function logTx(d: DeploymentRecord, label: string, txHash: string): void {
  d.txs.push({ label, txHash, at: new Date().toISOString() });
  saveDeployment(d);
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

/** Propose a Settings change, wait out its window, apply it. */
async function proposeAndApply(
  c: Ctx,
  d: DeploymentRecord,
  label: string,
  propose: () => Promise<{ built: BuiltTx; applyAfter: number }>,
  apply: () => Promise<BuiltTx>,
): Promise<void> {
  const p = await propose();
  logTx(d, `${label} (propose)`, await send(c, p.built));
  process.stdout.write(`  waiting until ${new Date(p.applyAfter).toISOString()} to apply`);
  while ((await chainTime(c.provider)) < p.applyAfter) {
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, 5000));
  }
  console.log("");
  logTx(d, `${label} (apply)`, await send(c, await apply()));
}

// ------------------------------------------------------------ commands

const commands: Record<string, (c: Ctx, args: string[]) => Promise<void>> = {
  async wallets(c) {
    console.log(`Network: ${c.env.network} via ${describeProvider(c.env.provider)}`);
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

  /** protocol-init <rateBps> <floorLovelace> [applyDelayMs] [treasury] */
  async "protocol-init"(c, [rate = "50", floor = "1000000", delay = String(DAY), treasuryArg]) {
    const w = await protocolWallet(c);
    const treasury = treasuryArg ?? (await w.getChangeAddress());
    const fee = { treasury, rateBps: Number(rate), floor: BigInt(floor) };
    const { built, deployment } = await launchSettingsInstance({
      ...c.input,
      wallet: w,
      current: feeConfigToData(fee),
      applyDelay: Number(delay),
    });
    const existing = loadDeployment(c.env.network);
    const d: DeploymentRecord = existing ?? {
      network: c.env.network,
      protocol: { ...deployment, treasury },
      fleet: deployment,
      vaults: [],
      txs: [],
    };
    d.protocol = { ...deployment, treasury };
    logTx(d, "protocol fee Settings launched", await send(c, built));
    console.log(`Fee: ${fee.rateBps} bps, floor ${ada(fee.floor)}, to ${treasury}; changes wait ${Number(delay) / HOUR} h`);
  },

  async "fleet-init"(c) {
    const d = record(c);
    const w = await ownerWallet(c);
    const { built, deployment } = await launchSettingsInstance({
      ...c.input,
      wallet: w,
      current: fleetConfigData(d.vaults.map((v) => v.agent)),
      applyDelay: 0,
    });
    d.fleet = deployment;
    logTx(d, "fleet Settings launched", await send(c, built));
  },

  /**
   * vault-create <name> <budgetAda> <periodHours> <cosignAboveAda> <expiryDays> <depositAda> [seller...]
   */
  async "vault-create"(c, [name, budget, periodH, cosign, expiryD, deposit, ...sellers]) {
    if (!name || !deposit) throw new Error("usage: vault-create <name> <budgetAda> <periodHours> <cosignAboveAda> <expiryDays> <depositAda> [seller...]");
    const d = record(c);
    if (d.vaults.some((v) => v.name === name)) throw new Error(`Vault ${name} exists`);
    const keys = loadAgentKeys();
    keys[name] ??= newMnemonic();
    saveAgentKeys(keys);
    const agent = await agentWallet(c, name);
    const float = await agent.getChangeAddress();
    const { deserializeAddress } = await import("@meshsdk/core");
    const now = await chainTime(c.provider);
    const owner = await ownerWallet(c);

    const plan = await planVault({ ...c.input, ownerWallet: owner }, {
      name,
      agent: deserializeAddress(float).pubKeyHash,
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

    // The agent joins the fleet before its vault can spend.
    const fleet = new Fleet({ ...c.input, wallet: owner }, d.fleet);
    const members = [...(await fleet.read()).members, plan.agent];
    await proposeAndApply(c, d, `fleet adds agent ${name}`, () => fleet.proposeMembers(members), () => fleet.applyPending());

    const vault = new Vault(c.input, plan, contextOf(d));
    const built = await vault.create(owner, [{ unit: "lovelace", quantity: toLovelace(deposit).toString() }], 5n * ADA);
    d.vaults.push(plan);
    logTx(d, `vault ${name} created`, await send(c, built, vault.address));

    const refs = await vault.publishReferenceScripts(owner);
    logTx(d, `vault ${name} reference scripts`, await send(c, refs.built));
    plan.refs = refs.refs;
    saveDeployment(d);
    console.log(`Vault ${name}: ${vault.address}\n  agent float: ${float}\n  policy (wallet NFT): ${vault.walletHash}`);
  },

  async status(c) {
    console.log(`Network: ${c.env.network} via ${describeProvider(c.env.provider)}`);
    console.log(`Blueprint bundled: ${hasBundledBlueprint()}`);
    const d = loadDeployment(c.env.network);
    if (!d) return console.log("No deployment yet.");
    const protocol = new ProtocolFee(c.input, d.protocol);
    const fee = await protocol.read();
    console.log(`Protocol fee: ${fee.current.rateBps} bps, floor ${ada(fee.current.floor)}, treasury ${fee.current.treasury}`);
    if (fee.pending) console.log(`  pending: ${fee.pending.value.rateBps} bps from ${new Date(fee.pending.applyAfter).toISOString()}`);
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
      const floatUtxos = await c.provider.fetchAddressUTxOs(v.float);
      const float = floatUtxos.flatMap((u) => u.output.amount).filter((a) => a.unit === "lovelace").reduce((x, a) => x + BigInt(a.quantity), 0n);
      const left = v.maxSpend - (s.state.period > now ? s.state.accSpend : 0n);
      console.log(
        `  ${v.name}: vault ${ada(s.balance)}, budget left ${ada(left)} of ${ada(v.maxSpend)} per ${v.interval / HOUR} h, ` +
          `float ${ada(float)}, loss limit ${ada(lossLimit(v, s.state, now, float))}, key expires ${new Date(v.expiresAt).toISOString()}`,
      );
    }
  },

  /** refill <name> <ada>: the agent refills its float (queues a co-sign above the limit). */
  async refill(c, [name, amount]) {
    const d = record(c);
    const vault = vaultOf(c, d, name!);
    const client = new AgentClient(vault, await agentWallet(c, name!), {
      onCosign: async (p) => {
        mkdirSync(PENDING_DIR, { recursive: true });
        writeFileSync(`${PENDING_DIR}/${p.id}.json`, `${JSON.stringify(p, null, 2)}\n`);
      },
    });
    const r = await client.requestRefill(toLovelace(amount!));
    if (r.status === "needs-cosign") {
      console.log(`Above the co-sign amount: waiting for the owner (just cosign ${r.pending.id})`);
      return;
    }
    await waitForTx(c.provider, r.txHash);
    logTx(d, `agent ${name} refill ${amount} ADA`, r.txHash);
  },

  /** pay <name> <to> <ada>: pay a seller from the agent's float. */
  async pay(c, [name, to, amount]) {
    const d = record(c);
    const client = new AgentClient(vaultOf(c, d, name!), await agentWallet(c, name!));
    const r = await client.pay(to!, toLovelace(amount!), (h) => waitForTx(c.provider, h));
    if (r.refill?.status === "submitted") logTx(d, `agent ${name} refill (automatic)`, r.refill.txHash);
    await waitForTx(c.provider, r.txHash);
    logTx(d, `agent ${name} paid ${amount} ADA from the float`, r.txHash);
  },

  async pending() {
    if (!existsSync(PENDING_DIR)) return console.log("No refills waiting for a co-sign.");
    for (const f of readdirSync(PENDING_DIR)) {
      const p = JSON.parse(readFileSync(`${PENDING_DIR}/${f}`, "utf-8")) as PendingCosign;
      console.log(`  ${p.id}: ${p.vault} refill ${ada(BigInt(p.amount))}, valid until ${new Date(p.validUntil).toISOString()}`);
    }
  },

  /** cosign <id>: the owner signs a waiting refill and submits it. */
  async cosign(c, [id]) {
    const d = record(c);
    const path = `${PENDING_DIR}/${id}.json`;
    const p = JSON.parse(readFileSync(path, "utf-8")) as PendingCosign;
    const hash = await cosignAndSubmit(await ownerWallet(c), p);
    await waitForTx(c.provider, hash);
    rmSync(path);
    logTx(d, `owner co-signed refill ${p.id}`, hash);
  },

  async freeze(c) {
    const d = record(c);
    const start = Date.now();
    const fleet = new Fleet({ ...c.input, wallet: await ownerWallet(c) }, d.fleet);
    await proposeAndApply(c, d, "fleet frozen", () => fleet.proposeFreeze(), () => fleet.applyPending());
    console.log(`Frozen: every agent spend now fails (${((Date.now() - start) / 1000).toFixed(0)} s from the command).`);
  },

  async unfreeze(c) {
    const d = record(c);
    const fleet = new Fleet({ ...c.input, wallet: await ownerWallet(c) }, d.fleet);
    await proposeAndApply(c, d, "fleet unfrozen", () => fleet.proposeUnfreeze(), () => fleet.applyPending());
  },

  async close(c, [name]) {
    const d = record(c);
    const vault = vaultOf(c, d, name!);
    logTx(d, `vault ${name} closed by the owner`, await send(c, await vault.close(await ownerWallet(c))));
  },

  /** fee-propose <rateBps> <floorLovelace>: the protocol proposes a new fee. */
  async "fee-propose"(c, [rate, floor]) {
    const d = record(c);
    const protocol = new ProtocolFee({ ...c.input, wallet: await protocolWallet(c) }, d.protocol);
    const p = await protocol.proposeFee({ treasury: d.protocol.treasury, rateBps: Number(rate), floor: BigInt(floor!) });
    logTx(d, `fee change proposed (${rate} bps)`, await send(c, p.built));
    console.log(`Applies from ${new Date(p.applyAfter).toISOString()} (just fee-apply)`);
  },

  async "fee-apply"(c) {
    const d = record(c);
    const protocol = new ProtocolFee({ ...c.input, wallet: await protocolWallet(c) }, d.protocol);
    logTx(d, "fee change applied", await send(c, await protocol.applyFee()));
  },

  /**
   * try <name> <ada> [expired]: build a refill without submitting and show
   * whether the on-chain rule accepts it (the demo of refusals).
   */
  async try(c, [name, amount, flag]) {
    const d = record(c);
    const vault = vaultOf(c, d, name!);
    const now = await chainTime(c.provider);
    try {
      const built = await vault.spend(await agentWallet(c, name!), toLovelace(amount!), flag === "expired" ? { validUntil: vault.deployment.expiresAt + HOUR } : {});
      console.log(`Accepted by every script (not submitted). Fee ${ada(built.fee)}.`);
    } catch (err) {
      console.log(`Refused at ${new Date(now).toISOString()}: ${(err as Error).message.split("\n").slice(0, 6).join("\n  ")}`);
    }
  },
};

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
