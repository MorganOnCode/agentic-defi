import { BrowserWallet, YaciProvider, customNetwork, type UTxO } from "@meshsdk/core";
import {
  ADA_BUDGET,
  cosignAndSubmit,
  Fleet,
  bigintReplacer,
  bigintReviver,
  Vault,
  chainTime,
  contextOf,
  feeConfigToData,
  fleetConfigData,
  launchSettingsInstance,
  lossLimit,
  planVault,
  type DeploymentRecord,
  type PendingCosign,
  type SettingsDeployment,
  type VaultDeployment,
} from "agentic-defi-off-chain";

import { api, type Agent } from "./api";

// The owner's key stays in the CIP-30 wallet. UTxOs and submission use the
// local devnet indexer, because a wallet pointed at preprod would read the
// wrong chain. Each step is one wallet signature.

type Clock = {
  name?: string;
  magic?: number;
  systemStart?: number;
  slotLengthMs?: number;
  epochLength?: number;
  slotConfig?: { slotLength: number };
};

export type Step = { id: string; label: string; state: "waiting" | "signing" | "done" | "error"; detail?: string };

type SigningWallet = {
  getChangeAddress(): Promise<string>;
  getUtxos(): Promise<UTxO[]>;
  getCollateral(): Promise<UTxO[]>;
  signTx(tx: string, partial?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
};

type Owner = {
  provider: YaciProvider;
  wallet: SigningWallet;
  network: ReturnType<typeof customNetwork>;
  address: string;
};

export async function ownerOf(walletName: string, address: string, indexerUrl: string, clock: Clock): Promise<Owner> {
  const browser = await BrowserWallet.enable(walletName);
  const provider = new YaciProvider(indexerUrl);
  const wallet = {
    getChangeAddress: async () => address,
    getUtxos: () => provider.fetchAddressUTxOs(address),
    getCollateral: () => provider.fetchAddressUTxOs(address),
    signTx: (tx: string, partial?: boolean) => browser.signTx(tx, partial ?? false),
    submitTx: (tx: string) => provider.submitTx(tx),
  };
  const network = networkOf(clock);
  return { provider, wallet, network, address };
}

function networkOf(clock: Clock): ReturnType<typeof customNetwork> {
  return clock.slotConfig
    ? clock as ReturnType<typeof customNetwork>
    : customNetwork({
        name: clock.name ?? "devnet",
        systemStart: clock.systemStart ?? 0,
        slotLengthMs: clock.slotLengthMs ?? 0,
        epochLength: clock.epochLength ?? 0,
        ...(clock.magic !== undefined ? { magic: clock.magic } : {}),
      });
}

/** Whether the fleet is frozen now, read from the chain; it needs no wallet. */
export async function fleetFrozen(indexerUrl: string, clock: Clock, fleet: SettingsDeployment): Promise<boolean> {
  const reader = new Fleet({ provider: new YaciProvider(indexerUrl), network: networkOf(clock) }, fleet);
  return (await reader.read()).frozen;
}

async function send(owner: Owner, built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }): Promise<string> {
  await built.sign();
  await built.submit();
  await seen(owner.provider, built.txHash);
  return built.txHash;
}

async function seen(provider: YaciProvider, txHash: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      const info = await provider.fetchTxInfo(txHash);
      if (info) return;
    } catch {
      // Not indexed yet.
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Transaction ${txHash} was sent but is not on the devnet yet`);
}

function wire(value: unknown): string {
  return JSON.stringify(value, bigintReplacer);
}

function readVault(raw: unknown): VaultDeployment {
  return JSON.parse(JSON.stringify(raw), bigintReviver) as VaultDeployment;
}

async function post(path: string, body: unknown): Promise<void> {
  await api(path, { method: "POST", body: wire(body) });
}

export async function launchFleet(
  owner: Owner,
  hasProtocol: boolean,
  onStep: (step: Step) => void,
): Promise<void> {
  const input = { provider: owner.provider, network: owner.network, wallet: owner.wallet as never };
  if (!hasProtocol) {
    onStep({ id: "fee", label: "Launch fee settings", state: "signing" });
    const fee = { treasury: owner.address, rateBps: 50, floor: 1_000_000n, tokenFloors: [] as [] };
    const launched = await launchSettingsInstance({ ...input, current: feeConfigToData(fee), applyDelay: 86_400_000 });
    const txHash = await send(owner, launched.built);
    await post("/api/chain/protocol", { txHash, deployment: launched.deployment, treasury: owner.address });
    onStep({ id: "fee", label: "Launch fee settings", state: "done", detail: txHash });
  }
  onStep({ id: "fleet", label: "Launch the fleet", state: "signing" });
  const fleet = await launchSettingsInstance({ ...input, current: fleetConfigData([]), applyDelay: 0 });
  const txHash = await send(owner, fleet.built);
  await post("/api/chain/fleet", { txHash, deployment: fleet.deployment });
  onStep({ id: "fleet", label: "Launch the fleet", state: "done", detail: txHash });
}

export async function fundVault(
  owner: Owner,
  agent: Agent,
  limits: { maxSpendAda: number; periodHours: number; cosignAda: number; expiryDays: number; depositAda: number; floatAda: number },
  protocol: SettingsDeployment & { treasury: string },
  fleet: SettingsDeployment,
  onStep: (step: Step) => void,
): Promise<void> {
  const input = { provider: owner.provider, network: owner.network };
  const record: DeploymentRecord = { network: "devnet", protocol, fleet, vaults: [], txs: [] };
  const fleetApi = new Fleet({ ...input, wallet: owner.wallet as never }, fleet);
  onStep({ id: "join", label: "Add the agent to the fleet", state: "signing" });
  const add = await fleetApi.proposeAddMember(agent.keyHash);
  if (add) {
    const proposed = await send(owner, add.built);
    await post("/api/chain/note", { txHash: proposed, label: `Fleet adds ${agent.name}` });
    onStep({ id: "join", label: "Add the agent to the fleet", state: "done", detail: proposed });
    onStep({ id: "apply", label: "Apply the fleet change", state: "waiting", detail: "Waiting until the proposal can apply" });
    while ((await chainTime(owner.provider)) < add.applyAfter) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    onStep({ id: "apply", label: "Apply the fleet change", state: "signing" });
    const applied = await fleetApi.applyPending(undefined, add.value);
    const applyHash = await send(owner, applied);
    await post("/api/chain/note", { txHash: applyHash, label: `Fleet applied ${agent.name}` });
    onStep({ id: "apply", label: "Apply the fleet change", state: "done", detail: applyHash });
  } else {
    onStep({ id: "join", label: "Add the agent to the fleet", state: "done", detail: "Already a member" });
  }

  const now = await chainTime(owner.provider);
  const ada = (n: number) => BigInt(Math.round(n * 1_000_000));
  onStep({ id: "create", label: "Create and fund the vault", state: "signing" });
  const plan = await planVault({ ...input, ownerWallet: owner.wallet as never }, {
    name: agent.name,
    agent: agent.keyHash,
    float: agent.floatAddress,
    expiresAt: now + limits.expiryDays * 86_400_000,
    budget: ADA_BUDGET,
    interval: limits.periodHours * 3_600_000,
    maxSpend: ada(limits.maxSpendAda),
    cosignAbove: ada(limits.cosignAda),
    sellers: [],
    treasury: protocol.treasury,
    maxTxFee: 3_000_000n,
  });
  const vault = new Vault(input, plan, contextOf(record));
  const created = await vault.create(owner.wallet as never, [{ unit: "lovelace", quantity: ada(limits.depositAda).toString() }], ada(limits.floatAda));
  const createHash = await send(owner, created);
  await post("/api/chain/vault", { txHash: createHash, deployment: plan, label: `Vault ${agent.name} created` });
  onStep({ id: "create", label: "Create and fund the vault", state: "done", detail: createHash });

  onStep({ id: "refs", label: "Publish reference scripts", state: "signing" });
  const refs = await vault.publishReferenceScripts(owner.wallet as never);
  const refsHash = await send(owner, refs.built);
  await post("/api/chain/vault", { txHash: refsHash, deployment: { ...plan, refs: refs.refs }, label: `Vault ${agent.name} reference scripts` });
  onStep({ id: "refs", label: "Publish reference scripts", state: "done", detail: refsHash });
}

export async function readLoss(owner: Owner, protocol: SettingsDeployment & { treasury: string }, fleet: SettingsDeployment, deployment: VaultDeployment): Promise<bigint> {
  const current = readVault(deployment);
  const vault = new Vault({ provider: owner.provider, network: owner.network }, current, contextOf({ network: "devnet", protocol, fleet, vaults: [], txs: [] }));
  const state = await vault.read();
  const now = await chainTime(owner.provider);
  const utxos = await owner.provider.fetchAddressUTxOs(current.float);
  const float = utxos.flatMap((u: UTxO) => u.output.amount).filter((a) => a.unit === "lovelace").reduce((s, a) => s + BigInt(a.quantity), 0n);
  if (!state) return float;
  return lossLimit(current, state.state, now, float);
}

// Freeze and unfreeze are the same two steps on the fleet Settings: propose
// the new threshold, wait for the apply delay, then apply exactly that value.
export async function steerFleet(owner: Owner, fleet: SettingsDeployment, kind: "freeze" | "unfreeze", onStep: (step: Step) => void): Promise<void> {
  const apiFleet = new Fleet({ provider: owner.provider, network: owner.network, wallet: owner.wallet as never }, fleet);
  const verb = kind === "freeze" ? "freeze" : "unfreeze";
  onStep({ id: kind, label: `Propose ${verb}`, state: "signing" });
  const proposed = kind === "freeze" ? await apiFleet.proposeFreeze() : await apiFleet.proposeUnfreeze();
  const hash = await send(owner, proposed.built);
  await post("/api/chain/note", { txHash: hash, label: `Fleet ${verb} proposed` });
  onStep({ id: kind, label: `Propose ${verb}`, state: "done", detail: hash });
  onStep({ id: `${kind}-apply`, label: `Apply ${verb}`, state: "waiting" });
  while ((await chainTime(owner.provider)) < proposed.applyAfter) await new Promise((r) => setTimeout(r, 1000));
  onStep({ id: `${kind}-apply`, label: `Apply ${verb}`, state: "signing" });
  const applied = await apiFleet.applyPending(undefined, proposed.value);
  const applyHash = await send(owner, applied);
  await post("/api/chain/note", { txHash: applyHash, label: kind === "freeze" ? "Fleet frozen" : "Fleet unfrozen" });
  onStep({ id: `${kind}-apply`, label: `Apply ${verb}`, state: "done", detail: applyHash });
}

export async function changeLimits(
  owner: Owner,
  protocol: SettingsDeployment & { treasury: string },
  fleet: SettingsDeployment,
  current: VaultDeployment,
  next: { maxSpendAda: number; cosignAda: number; expiryDays: number },
): Promise<string> {
  const deployment = readVault(current);
  const vault = new Vault({ provider: owner.provider, network: owner.network }, deployment, contextOf({ network: "devnet", protocol, fleet, vaults: [], txs: [] }));
  const now = await chainTime(owner.provider);
  const ada = (n: number) => BigInt(Math.round(n * 1_000_000));
  const updated: VaultDeployment = {
    ...deployment,
    maxSpend: ada(next.maxSpendAda),
    cosignAbove: ada(next.cosignAda),
    expiresAt: now + next.expiryDays * 86_400_000,
  };
  const changed = await vault.changeLimits(owner.wallet as never, updated);
  const txHash = await send(owner, changed.built);
  await post("/api/chain/vault", { txHash, deployment: changed.deployment, label: `Vault ${deployment.name} limits changed` });
  return txHash;
}

export async function closeVault(
  owner: Owner,
  protocol: SettingsDeployment & { treasury: string },
  fleet: SettingsDeployment,
  current: VaultDeployment,
): Promise<string> {
  const deployment = readVault(current);
  const vault = new Vault({ provider: owner.provider, network: owner.network }, deployment, contextOf({ network: "devnet", protocol, fleet, vaults: [], txs: [] }));
  const built = await vault.close(owner.wallet as never);
  const txHash = await send(owner, built);
  await post("/api/chain/closed", { txHash, name: deployment.name });
  return txHash;
}

export async function cosign(
  owner: Owner,
  request: PendingCosign,
  protocol: SettingsDeployment & { treasury: string },
  fleet: SettingsDeployment,
  deployment: VaultDeployment,
): Promise<void> {
  const vault = new Vault(
    { provider: owner.provider, network: owner.network },
    readVault(deployment),
    contextOf({ network: "devnet", protocol, fleet, vaults: [], txs: [] }),
  );
  const txHash = await cosignAndSubmit(owner.wallet, vault, request, request.id);
  await seen(owner.provider, txHash);
  await post(`/api/approvals/${request.id}/submitted`, { txHash });
}
