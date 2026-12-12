#!/usr/bin/env node
import { AgentClient, contextOf, parseDeployment, type DeploymentRecord, Vault } from "agentic-defi-off-chain";
import {
  createProvider,
  deploymentName,
  loadDeployment,
  loadEnv,
  providerEnvFile,
  readPendingQueue,
  queueWriter,
  resolveNetwork,
  waitForRefill,
  walletFromMnemonic,
} from "agentic-defi-off-chain/node";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { approvalPosterFromEnv, loadConnectedDeployment } from "./approvals.js";
import { vaultServer } from "./server.js";
import { spendWindow } from "./window.js";

// Started from the off-chain directory (see the Justfile), so the deployment
// record and the co-sign queue are the ones the operator commands use. The
// process holds this agent's key and nothing more: it reads only the root
// connection files and the provider key file (never off-chain/.env.local,
// which holds the owner's and the protocol's keys) and takes the one key from AGENT_MNEMONIC, never the
// agent key file. Stdout carries the protocol: say nothing on it.

const name = process.argv[2] ?? process.env.VAULT_NAME;
if (!name) {
  console.error("usage: agent-vault-mcp <vault name> (or VAULT_NAME)");
  process.exit(1);
}
const env = loadEnv(["../.env", "../.env.local", providerEnvFile()]);
const provider = createProvider(env.provider);
const network = await resolveNetwork(env, provider);
const approvalsUrl = process.env.APP_APPROVALS_URL?.trim();
const agentToken = process.env.APP_AGENT_TOKEN?.trim();
let d: DeploymentRecord | null;
let missing: string;
if (approvalsUrl && agentToken) {
  try {
    d = parseDeployment(JSON.stringify(await loadConnectedDeployment(approvalsUrl, agentToken)));
    missing = `The app has no funded vault named ${name}`;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
} else {
  d = loadDeployment(deploymentName(env));
  missing = `No vault named ${name} in the ${deploymentName(env)} deployment record`;
}
const v = d?.vaults.find((x) => x.name === name);
if (!d || !v) {
  console.error(missing);
  process.exit(1);
}
const mnemonic = (process.env.AGENT_MNEMONIC ?? "").trim();
delete process.env.AGENT_MNEMONIC;
if (!mnemonic) {
  console.error(`AGENT_MNEMONIC is not set: start the server with just -f mcp/Justfile serve ${name}`);
  process.exit(1);
}
const vault = new Vault({ provider, network, ...spendWindow(env.provider.kind) }, v, contextOf(d));
const fileQueue = queueWriter(d);
const remote = approvalPosterFromEnv();
const client = new AgentClient(vault, await walletFromMnemonic(provider, env.networkId, mnemonic), {
  onCosign: async (p) => {
    await fileQueue(p);
    if (remote) await remote(p);
  },
});
await vaultServer(client, (h) => waitForRefill(provider, h, vault), async () => readPendingQueue(d)).connect(new StdioServerTransport());
