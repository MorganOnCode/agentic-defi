#!/usr/bin/env node
import { AgentClient, contextOf, Vault } from "agentic-defi-off-chain";
import {
  createProvider,
  deploymentName,
  loadDeployment,
  loadEnv,
  pendingDir,
  queueWriter,
  resolveNetwork,
  waitForTx,
  walletFromMnemonic,
} from "agentic-defi-off-chain/node";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { PendingCosign } from "agentic-defi-off-chain";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { vaultServer } from "./server.js";

// Started from the off-chain directory (see the Justfile), so the deployment
// record and the co-sign queue are the ones the operator commands use. The
// process holds this agent's key and nothing more: it reads only the root
// connection files (never off-chain/.env.local, which holds the owner's and
// the protocol's keys) and takes the one key from AGENT_MNEMONIC, never the
// agent key file. Stdout carries the protocol: say nothing on it.

const name = process.argv[2] ?? process.env.VAULT_NAME;
if (!name) {
  console.error("usage: agent-vault-mcp <vault name> (or VAULT_NAME)");
  process.exit(1);
}
const env = loadEnv(["../.env", "../.env.local"]);
const provider = createProvider(env.provider);
const network = await resolveNetwork(env, provider);
const d = loadDeployment(deploymentName(env));
const v = d?.vaults.find((x) => x.name === name);
if (!d || !v) {
  console.error(`No vault named ${name} in the ${deploymentName(env)} deployment record`);
  process.exit(1);
}
const mnemonic = (process.env.AGENT_MNEMONIC ?? "").trim();
delete process.env.AGENT_MNEMONIC;
if (!mnemonic) {
  console.error(`AGENT_MNEMONIC is not set: start the server with just -f mcp/Justfile serve ${name}`);
  process.exit(1);
}
const vault = new Vault({ provider, network }, v, contextOf(d));
const client = new AgentClient(vault, await walletFromMnemonic(provider, env.networkId, mnemonic), { onCosign: queueWriter(d) });
// The queue the operator commands and the console read; a malformed file is
// skipped here, as the owner's pending command shows it.
const readQueue = async (): Promise<PendingCosign[]> => {
  const dir = pendingDir(d);
  if (!existsSync(dir)) return [];
  const found: PendingCosign[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    try {
      found.push(JSON.parse(readFileSync(`${dir}/${f}`, "utf-8")) as PendingCosign);
    } catch {
      // unreadable: not listed
    }
  }
  return found;
};
await vaultServer(client, (h) => waitForTx(provider, h), readQueue).connect(new StdioServerTransport());
