import type { SettingsDeployment, VaultContext, VaultDeployment } from "./vault.js";

// The record of one network's deployment: the protocol fee Settings instance,
// one owner's fleet Settings instance, the vaults and the transactions that
// made them. It holds public chain data only (seeds, key hashes, addresses,
// transaction hashes), so it is committed: deployments/<network>.json. The
// console reads it; the CLI writes it.

export type DeploymentRecord = {
  network: string;
  protocol: SettingsDeployment & { treasury: string };
  /** Absent until the owner runs fleet-init. */
  fleet?: SettingsDeployment;
  vaults: VaultDeployment[];
  /** Transaction hashes by what they did, in the order they were made. */
  txs: { label: string; txHash: string; at: string }[];
};

export function contextOf(d: DeploymentRecord): VaultContext {
  return { fleet: fleetOf(d), protocol: d.protocol };
}

export function fleetOf(d: DeploymentRecord): SettingsDeployment {
  if (!d.fleet) throw new Error("No fleet Settings yet: run fleet-init first");
  return d.fleet;
}

const BIGINT_FIELDS = new Set(["maxSpend", "maxTokenFloor", "cosignAbove", "maxTxFee", "floor"]);

/** JSON with bigints written as strings. */
export function serializeDeployment(d: DeploymentRecord): string {
  return `${JSON.stringify(d, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`;
}

export function parseDeployment(json: string): DeploymentRecord {
  return JSON.parse(json, (k, v) => (BIGINT_FIELDS.has(k) && typeof v === "string" ? BigInt(v) : v));
}
