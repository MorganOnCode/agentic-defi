import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  output,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";

import { type DeploymentRecord, parseDeployment, serializeDeployment } from "./deployment.js";
import { isPendingId, type PendingCosign, queueRow, type QueueRow } from "./agent.js";
import { blockfrostAt, blockfrostUrlServes, DEFAULT_PER_SECOND, demeterUrl, failureText, httpsBaseUrl, pacedBlockfrost, requestRate } from "./providers.js";
import { mergeEnvSources, providerEnvFile, readEnvFile } from "./provider-env.js";

// Node-only helpers: configuration from the environment, the chain provider,
// wallets, and the deployment record on disk. A frontend imports the package
// root instead, which has no Node-only dependencies.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;


// How this project reaches the chain, from the shared ../.env (the connection
// seam) and the git-ignored .env.local. The first that is set wins:
//
//   • INDEXER_URL            a local devnet (Yaci DevKit), no key needed
//   • DEMETER_API_KEY        Demeter's Blockfrost-compatible API
//   • BLOCKFROST_URL         a Blockfrost-compatible API at that base URL, such
//                            as a Demeter port, with BLOCKFROST_PROJECT_ID as
//                            its key; skipped when BLOCKFROST_NETWORK names
//                            another network
//   • BLOCKFROST_PROJECT_ID  Blockfrost
//   • otherwise              Koios's public API (KOIOS_API_KEY optional)
export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string }
  | { kind: "blockfrost-url"; url: string; key: string }
  | { kind: "blockfrost-key"; projectId: string }
  | { kind: "koios"; network: Network; token?: string };

export type NodeEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
};

export { providerEnvFile } from "./provider-env.js";

/**
 * What the demo agent and seller read: the root connection files and the
 * provider file, never off-chain/.env.local, which holds the operator's keys.
 */
export function demoEnvFiles(): string[] {
  return ["../.env", "../.env.local", providerEnvFile()];
}

export function loadEnv(envFiles = ["../.env", "../.env.local", ".env.local", ".env", providerEnvFile()]): NodeEnv {
  // The process environment comes first, then each file in order.
  const merged = mergeEnvSources([{ ...process.env }, ...envFiles.map(readEnvFile)]);
  for (const [k, v] of Object.entries(merged)) {
    if (v !== "" || process.env[k] !== undefined) process.env[k] = v;
  }
  const network = (process.env.CARDANO_NETWORK ?? "preview") as Network;
  if (!(network in NETWORK_IDS)) {
    throw new Error("CARDANO_NETWORK must be one of preview, preprod or mainnet");
  }
  const env = (k: string) => (process.env[k] ?? "").trim();
  let provider: ProviderConfig;
  if (env("INDEXER_URL")) {
    provider = { kind: "yaci", url: env("INDEXER_URL"), adminUrl: env("YACI_ADMIN_URL") || undefined };
  } else if (env("DEMETER_API_KEY")) {
    provider = { kind: "blockfrost", url: demeterUrl(network, env("DEMETER_API_KEY")) };
  } else if (env("BLOCKFROST_URL") && env("BLOCKFROST_PROJECT_ID") && blockfrostUrlServes(env("BLOCKFROST_NETWORK"), network)) {
    provider = { kind: "blockfrost-url", url: httpsBaseUrl(env("BLOCKFROST_URL")), key: env("BLOCKFROST_PROJECT_ID") };
  } else if (env("BLOCKFROST_PROJECT_ID") && !env("BLOCKFROST_URL")) {
    // A key that belongs to a BLOCKFROST_URL is not a blockfrost.io project id.
    provider = { kind: "blockfrost-key", projectId: env("BLOCKFROST_PROJECT_ID") };
  } else {
    provider = { kind: "koios", network, token: env("KOIOS_API_KEY") || undefined };
  }
  // A run that checked its connection once (the demo script) pins it here, so
  // a later process cannot be sent elsewhere by a changed .env, such as a
  // stopped devnet clearing INDEXER_URL in the middle of the run.
  const connection = `${network} via ${describeProvider(provider)}`;
  const pinned = env("CARDANO_INIT_EXPECT_CONNECTION");
  if (pinned && pinned !== connection) {
    throw new Error(`This run was checked on ${pinned}, but the connection is now ${connection}; stopping`);
  }
  return { network, networkId: NETWORK_IDS[network], provider };
}

/** The connection as the CLI prints it and a pinned run compares it. */
export function describeConnection(env: NodeEnv): string {
  return `${env.network} via ${describeProvider(env.provider)}`;
}

export function createProvider(config: ProviderConfig): ChainProvider {
  switch (config.kind) {
    case "yaci":
      return config.adminUrl ? new YaciProvider(config.url, config.adminUrl) : new YaciProvider(config.url);
    case "blockfrost":
      // Demeter by key: the same key limit and pacing as a BLOCKFROST_URL.
      return pacedBlockfrost(config.url, requestRate(process.env.BLOCKFROST_MAX_RPS, DEFAULT_PER_SECOND));
    case "blockfrost-key":
      return new BlockfrostProvider(config.projectId);
    case "blockfrost-url":
      // Four requests a second per process unless BLOCKFROST_MAX_RPS says
      // otherwise, under the key's limit of five (see paceRequests).
      return blockfrostAt(config.url, config.key, requestRate(process.env.BLOCKFROST_MAX_RPS, DEFAULT_PER_SECOND));
    case "koios":
      // Pass the network name: given a base URL, Mesh's KoiosProvider assumes
      // mainnet and finds no UTxOs at test addresses. Without a token it sends
      // no Authorization header, which the public API accepts.
      return new KoiosProvider(config.network === "mainnet" ? "api" : config.network, config.token as string);
  }
}

export function describeProvider(config: ProviderConfig): string {
  switch (config.kind) {
    case "yaci":
      return `local devnet at ${config.url}`;
    case "blockfrost":
      return `Demeter (Blockfrost-compatible) ${endpointId(config)}`;
    case "blockfrost-key":
      return `Blockfrost ${endpointId(config)}`;
    case "blockfrost-url":
      return `Blockfrost-compatible API at BLOCKFROST_URL ${endpointId(config)}`;
    case "koios":
      return config.token ? `Koios (with key) ${endpointId(config)}` : "Koios public API";
  }
}

// Two keyed endpoints read alike by name; this short digest of the address
// and key tells them apart, so a pinned run (CARDANO_INIT_EXPECT_CONNECTION)
// refuses another endpoint, without printing either.
function endpointId(config: ProviderConfig): string {
  return `[endpoint ${createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 12)}]`;
}

/**
 * The network to build for. A public network is known by name. A local devnet
 * is a `customNetwork` with its own slot clock, read from its indexer.
 */
export async function resolveNetwork(env: NodeEnv, provider: ChainProvider): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;
  return devnetNetworkOf(provider);
}

async function devnetNetworkOf(provider: ChainProvider): Promise<NetworkInput> {
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * A mnemonic-backed wallet on `provider`. The wallet and the builders share one
 * provider object on purpose: MeshWallet reads its UTxOs through the
 * provider's shared cache, and a submit clears it.
 */
export async function walletFromMnemonic(
  provider: ChainProvider,
  networkId: 0 | 1,
  mnemonic: string,
): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: mnemonic.trim().split(/\s+/) },
  });
  await wallet.init();
  return wallet;
}

export function newMnemonic(): string {
  const brewed = MeshWallet.brew();
  return Array.isArray(brewed) ? brewed.join(" ") : String(brewed);
}

/** A required secret from the environment, with a pointer to .env.example. */
export function secret(name: string): string {
  const value = (process.env[name] ?? "").trim();
  if (!value) throw new Error(`${name} is not set; see off-chain/.env.example`);
  return value;
}

// ------------------------------------------------------------ deployment

/**
 * The name a deployment record is kept under: the public network's name, or
 * "devnet" for a local Yaci chain, so a devnet run never writes over the
 * record of the public network the .env names.
 */
export function deploymentName(env: NodeEnv): string {
  return env.provider.kind === "yaci" ? "devnet" : env.network;
}

export function deploymentPath(name: string): string {
  return `../deployments/${name}.json`;
}

export function loadDeployment(name: string): DeploymentRecord | null {
  const path = deploymentPath(name);
  return existsSync(path) ? parseDeployment(readFileSync(path, "utf-8")) : null;
}

/**
 * Replace a file whole: write a private temporary file beside it, flush it to
 * disk, then rename it over the old one, so an interrupted save leaves the
 * previous file intact rather than a truncated one. The agent key file is the
 * only copy of funded floats' keys.
 */
function replaceFile(path: string, content: string, mode = 0o600): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", mode);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  // The rename lives in the directory: sync it too, or a power loss can
  // bring back the old name's contents after the save reported success.
  const dir = openSync(dirname(path) || ".", "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

function saveDeployment(d: DeploymentRecord): void {
  const path = deploymentPath(d.network);
  mkdirSync(dirname(path), { recursive: true });
  replaceFile(path, serializeDeployment(d), 0o644);
}

const LOCK_FILE = "../deployments/.lock";

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Run `change` while holding the lock on the local records (the deployment
 * records and the agent keys). It is held only for a synchronous
 * read-change-write, never across a network wait, so one command's chain
 * confirmation never holds up another, such as a freeze. Taking the lock is
 * an exclusive create; releasing it removes only the file this call created.
 * A lock whose process has died is not taken over: two processes could both
 * see it dead and remove each other's new lock, so a person removes it.
 */
export function withRecordLock<T>(change: () => T): T {
  mkdirSync(dirname(LOCK_FILE), { recursive: true });
  const token = `${process.pid} ${randomBytes(8).toString("hex")}`;
  const until = Date.now() + 10_000;
  for (;;) {
    try {
      writeFileSync(LOCK_FILE, token, { flag: "wx" });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (Date.now() > until) {
        const pid = Number(readFileSync(LOCK_FILE, "utf-8").split(" ")[0]);
        throw new Error(
          processAlive(pid)
            ? `Process ${pid} holds ${LOCK_FILE}; try again`
            : `${LOCK_FILE} was left by process ${pid}, which has exited; remove it if no other command is running`,
        );
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return change();
  } finally {
    if (readFileSync(LOCK_FILE, "utf-8") === token) rmSync(LOCK_FILE);
  }
}

/**
 * Change the deployment record `name` as it is on disk now: `change` gets
 * the current record (null when there is none) and returns the one to save.
 */
export function updateDeployment(name: string, change: (current: DeploymentRecord | null) => DeploymentRecord): DeploymentRecord {
  return withRecordLock(() => {
    const next = change(loadDeployment(name));
    saveDeployment(next);
    return next;
  });
}

/** Refills waiting for a co-sign, one git-ignored folder per deployment. */
export function pendingDir(d: DeploymentRecord): string {
  return `pending/${d.network}`;
}

/** The queue file of one pending refill; refuses anything but a transaction hash. */
export function pendingPath(d: DeploymentRecord, id: string): string {
  if (!isPendingId(id)) throw new Error(`${id} is not a pending co-sign id (a transaction hash)`);
  return `${pendingDir(d)}/${id}.json`;
}

/** The `onCosign` handler that queues a refill for the owner. */
export function queueWriter(d: DeploymentRecord): (p: PendingCosign) => Promise<void> {
  return async (p) => {
    mkdirSync(pendingDir(d), { recursive: true });
    writeFileSync(pendingPath(d, p.id), `${JSON.stringify(p, null, 2)}\n`);
  };
}

/** Every request file in the deployment's co-sign queue, each checked on its own (see queueRow). */
export function readPendingQueue(d: DeploymentRecord): QueueRow[] {
  const dir = pendingDir(d);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json") && isPendingId(f.slice(0, -5)))
    .map((f) => {
      const id = f.slice(0, -5);
      try {
        return queueRow(id, readFileSync(`${dir}/${f}`, "utf-8"));
      } catch (err) {
        return { id, problem: `unreadable (${(err as Error).message})` };
      }
    });
}

/** Agent keys stay in this git-ignored file, one mnemonic per vault name. */
export const AGENT_KEYS_FILE = ".agent-keys.json";

export function loadAgentKeys(): Record<string, string> {
  return existsSync(AGENT_KEYS_FILE) ? JSON.parse(readFileSync(AGENT_KEYS_FILE, "utf-8")) : {};
}

function saveAgentKeys(keys: Record<string, string>): void {
  replaceFile(AGENT_KEYS_FILE, `${JSON.stringify(keys, null, 2)}\n`);
}

/** The key of agent `name`, made and saved first if there is none yet. */
export function ensureAgentKey(name: string, make: () => string): string {
  return withRecordLock(() => {
    const keys = loadAgentKeys();
    if (!keys[name]) {
      keys[name] = make();
      saveAgentKeys(keys);
    }
    return keys[name]!;
  });
}

// ------------------------------------------------------------ waiting

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). With
 * `address`, also wait until that address lists them: a public indexer can
 * serve a tx before its address index catches up.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 300_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(3000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/**
 * Wait until a refill is readable where its next users look: the float's
 * address (a payment builds from it) and the vault's (the budget read and the
 * next refill start from its continuation). Each address index can lag the
 * transaction index on a public provider.
 */
export async function waitForRefill(
  provider: ChainProvider,
  txHash: string,
  vault: { address: string; deployment: { float: string } },
): Promise<void> {
  await waitForTx(provider, txHash, vault.deployment.float);
  await waitForTx(provider, txHash, vault.address);
}

// Yaci DevKit funds accounts 0-19 of its published default phrase with 10,000
// ADA each at genesis and prints their addresses when a devnet starts. It is a
// test phrase for throwaway devnets and holds nothing on any public network.
const DEVNET_GENESIS_WORDS = [...Array<string>(23).fill("test"), "sauce"];
const DEVNET_GENESIS_ACCOUNTS = 20;

/**
 * On a local Yaci devnet, pay `address` one output per amount in `ada` (whole
 * ADA) from the devnet's genesis accounts, in one transaction, and wait until
 * the address holds them. Returns the transaction's hash.
 *
 * Tests fund wallets this way instead of through the faucet (topupOnDevnet):
 * on Yaci DevKit 0.12.0 the faucet now and then answers "Topup failed" within
 * a fraction of a second and submits nothing, so a test that relies on it
 * fails at random. This path either lands or throws the node's reason.
 *
 * The first genesis account that holds enough pays, so two processes funding
 * at the same moment would spend the same outputs: fund from one at a time.
 */
export async function fundOnDevnet(provider: YaciProvider, address: string, ada: string[]): Promise<string> {
  if (ada.length === 0) throw new Error("fundOnDevnet needs at least one amount");
  const network = await devnetNetworkOf(provider);
  const parts = ada.map((amount) =>
    output({ address, value: [{ unit: "lovelace", quantity: (BigInt(amount) * 1_000_000n).toString() }] }),
  );
  for (let accountIndex = 0; accountIndex < DEVNET_GENESIS_ACCOUNTS; accountIndex++) {
    const payer = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: DEVNET_GENESIS_WORDS },
      accountIndex,
    });
    await payer.init();
    let built;
    try {
      built = await new TxBuilder({ network, provider }).build(parts, { payer });
    } catch (err) {
      // This account is spent down (a long-lived devnet): the next one pays.
      if ((err as { code?: string }).code === "INSUFFICIENT_FUNDS") continue;
      throw err;
    }
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    return built.txHash;
  }
  throw new Error(
    `None of the devnet's ${DEVNET_GENESIS_ACCOUNTS} genesis accounts holds ${ada.join(" + ")} ADA: start a fresh devnet`,
  );
}

/** On a local Yaci devnet, fund an address from its faucet (amount in ADA). */
export async function topupOnDevnet(provider: ChainProvider, address: string, ada: string): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}

/**
 * End a command that failed: print the error once, as failureText reads it,
 * and exit with status 1. An uncaught error would also print its cause, which
 * for an unknown submit is Mesh's advice about calling submit() again on the
 * same object, an operation a person repeating the command is not doing.
 */
export function failAndExit(err: unknown): never {
  console.error(failureText(err));
  process.exit(1);
}
