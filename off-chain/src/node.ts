import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { type DeploymentRecord, parseDeployment, serializeDeployment } from "./deployment.js";

// Node-only helpers: configuration from the environment, the chain provider,
// wallets, and the deployment record on disk. A frontend imports the package
// root instead, which has no Node-only dependencies.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

const koiosUrl = (network: Network) =>
  network === "mainnet" ? "https://api.koios.rest/api/v1" : `https://${network}.koios.rest/api/v1`;

// How this project reaches the chain, from the shared ../.env (the connection
// seam) and the git-ignored .env.local. The first that is set wins:
//
//   • INDEXER_URL            a local devnet (Yaci DevKit), no key needed
//   • DEMETER_API_KEY        Demeter's Blockfrost-compatible API
//   • BLOCKFROST_PROJECT_ID  Blockfrost
//   • otherwise              Koios's public API (KOIOS_API_KEY optional)
export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string }
  | { kind: "blockfrost-key"; projectId: string }
  | { kind: "koios"; network: Network; token?: string };

export type NodeEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
};

export function loadEnv(envFiles = ["../.env", "../.env.local", ".env.local", ".env"]): NodeEnv {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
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
  } else if (env("BLOCKFROST_PROJECT_ID")) {
    provider = { kind: "blockfrost-key", projectId: env("BLOCKFROST_PROJECT_ID") };
  } else {
    provider = { kind: "koios", network, token: env("KOIOS_API_KEY") || undefined };
  }
  return { network, networkId: NETWORK_IDS[network], provider };
}

export function createProvider(config: ProviderConfig): ChainProvider {
  switch (config.kind) {
    case "yaci":
      return config.adminUrl ? new YaciProvider(config.url, config.adminUrl) : new YaciProvider(config.url);
    case "blockfrost":
      return new BlockfrostProvider(config.url);
    case "blockfrost-key":
      return new BlockfrostProvider(config.projectId);
    case "koios":
      return config.token
        ? new KoiosProvider(config.network === "mainnet" ? "api" : config.network, config.token)
        : new KoiosProvider(koiosUrl(config.network));
  }
}

export function describeProvider(config: ProviderConfig): string {
  switch (config.kind) {
    case "yaci":
      return `local devnet at ${config.url}`;
    case "blockfrost":
      return "Demeter (Blockfrost-compatible)";
    case "blockfrost-key":
      return "Blockfrost";
    case "koios":
      return config.token ? "Koios (with key)" : "Koios public API";
  }
}

/**
 * The network to build for. A public network is known by name. A local devnet
 * is a `customNetwork` with its own slot clock, read from its indexer.
 */
export async function resolveNetwork(env: NodeEnv, provider: ChainProvider): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;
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

export function deploymentPath(network: string): string {
  return `../deployments/${network}.json`;
}

export function loadDeployment(network: string): DeploymentRecord | null {
  const path = deploymentPath(network);
  return existsSync(path) ? parseDeployment(readFileSync(path, "utf-8")) : null;
}

export function saveDeployment(d: DeploymentRecord): void {
  const path = deploymentPath(d.network);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, serializeDeployment(d));
}

/** Agent keys stay in this git-ignored file, one mnemonic per vault name. */
export const AGENT_KEYS_FILE = ".agent-keys.json";

export function loadAgentKeys(): Record<string, string> {
  return existsSync(AGENT_KEYS_FILE) ? JSON.parse(readFileSync(AGENT_KEYS_FILE, "utf-8")) : {};
}

export function saveAgentKeys(keys: Record<string, string>): void {
  writeFileSync(AGENT_KEYS_FILE, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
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

/** On a local Yaci devnet, fund an address from its faucet (amount in ADA). */
export async function topupOnDevnet(provider: ChainProvider, address: string, ada: string): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
