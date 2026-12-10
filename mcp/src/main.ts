#!/usr/bin/env node
import { AgentClient, contextOf, Vault } from "agentic-defi-off-chain";
import {
  createProvider,
  deploymentName,
  loadAgentKeys,
  loadDeployment,
  loadEnv,
  queueWriter,
  resolveNetwork,
  waitForTx,
  walletFromMnemonic,
} from "agentic-defi-off-chain/node";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { vaultServer } from "./server.js";

// Started from the off-chain directory (see the Justfile), so the deployment
// record, the agent key file and the co-sign queue are the ones the operator
// commands use. Stdout carries the protocol: say nothing on it.

const name = process.argv[2] ?? process.env.VAULT_NAME;
if (!name) {
  console.error("usage: agent-vault-mcp <vault name> (or VAULT_NAME)");
  process.exit(1);
}
const env = loadEnv();
const provider = createProvider(env.provider);
const network = await resolveNetwork(env, provider);
const d = loadDeployment(deploymentName(env));
const v = d?.vaults.find((x) => x.name === name);
if (!d || !v) {
  console.error(`No vault named ${name} in the ${deploymentName(env)} deployment record`);
  process.exit(1);
}
const mnemonic = loadAgentKeys()[name];
if (!mnemonic) {
  console.error(`No key for agent ${name} in .agent-keys.json`);
  process.exit(1);
}
const vault = new Vault({ provider, network }, v, contextOf(d));
const client = new AgentClient(vault, await walletFromMnemonic(provider, env.networkId, mnemonic), { onCosign: queueWriter(d) });
await vaultServer(client, (h) => waitForTx(provider, h)).connect(new StdioServerTransport());
