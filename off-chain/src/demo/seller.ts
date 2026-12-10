import { createServer } from "node:http";

import { createProvider, loadEnv, secret, waitForTx, walletFromMnemonic } from "../node.js";

// A demo seller: an HTTP API that answers 402 Payment Required with a price
// and an address, and serves the resource once it sees a payment of that price
// to that address on chain. It is the "paid API" the demo agent buys from. It
// follows the shape of HTTP 402 payments; it is not an x402 facilitator.
//
//   SELLER_MNEMONIC   the seller's wallet (git-ignored .env.local)
//   SELLER_PORT       default 4402
//   SELLER_PRICE_ADA  default 1

const env = loadEnv();
const provider = createProvider(env.provider);
const wallet = await walletFromMnemonic(provider, env.networkId, secret("SELLER_MNEMONIC"));
const address = await wallet.getChangeAddress();
const price = BigInt(Math.round(Number(process.env.SELLER_PRICE_ADA ?? "1") * 1e6));
const port = Number(process.env.SELLER_PORT ?? "4402");
const spent = new Set<string>();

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
  if (spent.has(proof)) return json(402, { error: "payment already used" });
  try {
    if (!(await paid(proof))) return json(402, { error: "payment not found or too small" });
  } catch {
    return json(402, { error: "payment not confirmed" });
  }
  spent.add(proof);
  console.log(`served /quote for ${proof}`);
  json(200, { quote: `ADA/USD ${(0.4 + Math.random() / 10).toFixed(4)}`, paidWith: proof });
}).listen(port, () => {
  console.log(`Demo seller on http://localhost:${port}/quote, ${Number(price) / 1e6} ADA a call to ${address}`);
});
