import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

import { createProvider, loadEnv, providerEnvFile, waitForTx } from "../node.js";

// A demo seller: an HTTP API that answers 402 Payment Required with a price
// and an address, and serves the resource once it sees a payment of that price
// to that address on chain. It is the "paid API" the demo agent buys from. It
// follows the shape of HTTP 402 payments; it is not an x402 facilitator, and
// its receipt check is a local demo: it listens on 127.0.0.1 only, and a
// payment counts once, for whoever shows its hash first.
//
//   SELLER_ADDRESS    the address payments go to (it never signs, so no key)
//   SELLER_PORT       default 4402
//   SELLER_PRICE_ADA  default 1

// Only the root connection files and the CLI's provider file: the seller never signs, so it reads no
// file holding a key; its address comes from the environment.
const env = loadEnv(["../.env", "../.env.local", providerEnvFile()]);
const provider = createProvider(env.provider);
const address = (process.env.SELLER_ADDRESS ?? "").trim();
if (!address) throw new Error("SELLER_ADDRESS is not set");
const price = BigInt(Math.round(Number(process.env.SELLER_PRICE_ADA ?? "1") * 1e6));
const port = Number(process.env.SELLER_PORT ?? "4402");
// Payments already used, kept across restarts.
const SPENT_FILE = ".seller-spent";
const spent = new Set<string>(existsSync(SPENT_FILE) ? readFileSync(SPENT_FILE, "utf-8").split("\n").filter(Boolean) : []);

/** Whether `txHash` pays at least `price` lovelace to this seller. */
async function paid(txHash: string): Promise<boolean> {
  await waitForTx(provider, txHash, undefined, 120_000);
  const outputs = await provider.fetchUTxOs(txHash);
  const received = outputs
    .filter((u) => u.output.address === address)
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === "lovelace")
    .reduce((s, a) => s + BigInt(a.quantity), 0n);
  return received >= price;
}

createServer(async (req, res) => {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.url !== "/quote") return json(404, { error: "try GET /quote" });
  const proof = String(req.headers["x-payment-tx"] ?? "");
  if (!proof) {
    return json(402, { price: price.toString(), unit: "lovelace", payTo: address, network: env.network });
  }
  if (!/^[0-9a-f]{64}$/.test(proof)) return json(400, { error: "x-payment-tx must be a transaction hash" });
  if (spent.has(proof)) return json(402, { error: "payment already used" });
  // Claim the payment before the await, so two requests cannot both use it.
  spent.add(proof);
  let ok = false;
  try {
    ok = await paid(proof);
  } catch {
    ok = false;
  }
  if (!ok) {
    spent.delete(proof);
    return json(402, { error: "payment not found, too small or not confirmed" });
  }
  appendFileSync(SPENT_FILE, `${proof}\n`);
  console.log(`served /quote for ${proof}`);
  json(200, { quote: `ADA/USD ${(0.4 + Math.random() / 10).toFixed(4)}`, paidWith: proof });
}).listen(port, "127.0.0.1", () => {
  console.log(`Demo seller on http://localhost:${port}/quote, ${Number(price) / 1e6} ADA a call to ${address}`);
});
