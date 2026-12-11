import { AgentClient } from "../agent.js";
import { contextOf } from "../deployment.js";
import {
  createProvider,
  deploymentName,
  loadDeployment,
  demoEnvFiles,
  loadEnv,
  queueWriter,
  resolveNetwork,
  waitForRefill,
  waitForTx,
  walletFromMnemonic,
} from "../node.js";
import { failureText } from "../providers.js";
import { unitOf, Vault } from "../vault.js";

// A demo agent: a team treasury's research agent buying data from the demo
// seller, paying each 402 from its float, and refilling the float from the
// vault the treasury funded by itself when it runs low. It never holds more
// than its float; the vault's rules cap the refills.
//
//   just -f off-chain/Justfile demo-agent <vault-name> [calls] [seller-url]
//
// It holds this agent's key and nothing more: it reads only the root
// connection files and the provider file the CLI reads (never
// off-chain/.env.local, which holds the owner's and the protocol's keys) and takes the one key from AGENT_MNEMONIC, which the
// recipe fills from the agent key file in a separate short process. It pays
// only SELLER_ADDRESS, whatever address a server on the seller URL names.

const [name, callsArg = "3", sellerUrl = "http://localhost:4402/quote"] = process.argv.slice(2);
if (!name) throw new Error("usage: demo-agent <vault-name> [calls] [seller-url]");

const env = loadEnv(demoEnvFiles());
const mnemonic = (process.env.AGENT_MNEMONIC ?? "").trim();
delete process.env.AGENT_MNEMONIC;
if (!mnemonic) throw new Error(`AGENT_MNEMONIC is not set: start the demo agent with just demo-agent ${name}`);
const seller = (process.env.SELLER_ADDRESS ?? "").trim();
if (!seller) throw new Error("SELLER_ADDRESS is not set: the agent pays only the seller it is told to");
const provider = createProvider(env.provider);
const network = await resolveNetwork(env, provider);
const d = loadDeployment(deploymentName(env));
const deployment = d?.vaults.find((v) => v.name === name);
if (!d || !deployment) throw new Error(`No vault ${name} in deployments/${deploymentName(env)}.json`);

const wallet = await walletFromMnemonic(provider, env.networkId, mnemonic);
const client = new AgentClient(new Vault({ provider, network }, deployment, contextOf(d)), wallet, {
  floatTarget: 8_000_000n,
  onCosign: queueWriter(d),
});

const unit = unitOf(deployment.budget);
const show = (q: bigint) => (unit === "lovelace" ? `${(Number(q) / 1e6).toFixed(2)} ADA` : `${q} of ${unit}`);

for (let i = 1; i <= Number(callsArg); i++) {
  const ask = await fetch(sellerUrl);
  if (ask.status !== 402) {
    console.log(`call ${i}: seller answered ${ask.status}`);
    continue;
  }
  const invoice = (await ask.json()) as { price: string; unit?: string; payTo: string; network?: string };
  const { price, payTo } = invoice;
  if (payTo !== seller) {
    console.log(`call ${i}: the server asks to be paid at ${payTo}, not the configured seller; stopping`);
    break;
  }
  // Pay only what this vault budgets, on this network: a price in another
  // asset would be paid in the wrong one.
  if ((invoice.unit ?? "lovelace") !== unit || invoice.network !== env.network) {
    console.log(`call ${i}: the seller asks for ${invoice.unit ?? "lovelace"} on ${invoice.network}; this vault pays ${unit} on ${env.network}; stopping`);
    break;
  }
  const s = await client.status();
  console.log(`call ${i}: price ${show(BigInt(price))}; float ${show(s.float)}, budget left ${show(s.budgetLeft)}`);
  const payment = await client.pay(payTo, BigInt(price), (h) => waitForRefill(provider, h, client.vault)).catch((err: unknown) => {
    // Mesh's submit wrapper drops an unknown submit's hash from its message.
    throw new Error(failureText(err), { cause: err });
  });
  if (payment.status === "needs-cosign") {
    console.log(`  the refill needs the owner's co-sign: queued ${payment.pending.id}; stopping`);
    break;
  }
  if (payment.status === "refill-unconfirmed") {
    console.log(`  refill ${payment.refill.txHash} was sent but not seen in a block in time, so nothing was paid; stopping`);
    break;
  }
  if (payment.refill?.status === "submitted") {
    console.log(`  refilled the float from the vault: ${payment.refill.txHash}`);
  }
  await waitForTx(provider, payment.txHash);
  const answer = await fetch(sellerUrl, { headers: { "x-payment-tx": payment.txHash } });
  console.log(`  paid ${payment.txHash}; seller: ${answer.status} ${await answer.text()}`);
}
