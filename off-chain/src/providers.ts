// Provider addresses and reads shared by the CLI and the console.

import { BlockfrostProvider, type IFetcher, type UTxO } from "@meshsdk/core";

/** Demeter's Blockfrost-compatible API, authenticated by the key in the hostname. */
export function demeterUrl(network: "preview" | "preprod" | "mainnet", apiKey: string): string {
  return `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;
}

/**
 * BLOCKFROST_URL as an absolute https:// base URL, or an error. Mesh reads
 * any text not starting with "http" or "/" as a blockfrost.io project id,
 * and plain HTTP would carry the key in the clear.
 */
export function httpsBaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("BLOCKFROST_URL must be an absolute https:// address");
  }
  if (parsed.protocol !== "https:") throw new Error("BLOCKFROST_URL must be an absolute https:// address");
  return parsed.href.replace(/\/$/, "");
}

/**
 * A Blockfrost-compatible API at its own base URL, such as a Demeter port,
 * which takes its key in the dmtr-api-key header. Mesh sends no key for a
 * base URL, so the header is set on its HTTP client here.
 */
export function blockfrostAt(url: string, key: string): BlockfrostProvider {
  const provider = new BlockfrostProvider(httpsBaseUrl(url));
  const http = (provider as unknown as {
    _axiosInstance: { defaults: { headers: { common: Record<string, string> }; adapter: unknown; fetchOptions: unknown; maxRedirects: number } };
  })._axiosInstance;
  http.defaults.headers.common["dmtr-api-key"] = key;
  // A redirect would carry the key to wherever it points: Node's redirect
  // follower and the browser both keep custom headers across hosts. The
  // fetch adapter refuses every redirect, in Node and in the browser alike.
  http.defaults.adapter = "fetch";
  http.defaults.fetchOptions = { redirect: "error" };
  http.defaults.maxRedirects = 0;
  return provider;
}

/**
 * Whether a Blockfrost URL configured for `configured` (blank: unstated) may
 * serve `network`: a key for one network must not read another.
 */
export function blockfrostUrlServes(configured: string, network: string): boolean {
  return configured === "" || configured === network;
}

/**
 * Every UTxO at an address, failing closed. Mesh's providers answer [] when
 * the request fails, which reads as an empty address: a vault that looks
 * closed, a float that looks empty, no drip locks. An empty answer is
 * confirmed by a request that throws on failure before anything is decided
 * from it.
 */
export async function readAddressUTxOs(provider: IFetcher, address: string): Promise<UTxO[]> {
  const utxos = await provider.fetchAddressUTxOs(address);
  if (utxos.length > 0) return utxos;
  const p = provider as unknown as {
    _axiosInstance?: { defaults?: { baseURL?: string } };
    post(url: string, body: unknown): Promise<unknown>;
    get(url: string): Promise<unknown>;
  };
  // Koios reads addresses by POST; Blockfrost, Demeter and Yaci Store by GET.
  const koios = String(p._axiosInstance?.defaults?.baseURL ?? "").includes("koios");
  // Only an answer that is about this address and well formed can say it is
  // empty; anything else is a failed read.
  let held = Number.NaN;
  try {
    if (koios) {
      // Koios lists nothing for an address that has never held anything.
      const info = await p.post("address_info", { _addresses: [address] });
      if (Array.isArray(info) && info.every((i) => i?.address === address && Array.isArray(i.utxo_set))) {
        held = info.reduce((n: number, i: { utxo_set: unknown[] }) => n + i.utxo_set.length, 0);
      }
    } else {
      const page = await p.get(`addresses/${address}/utxos?page=1`);
      if (Array.isArray(page) && page.every((u) => u?.address === address)) held = page.length;
    }
  } catch (e) {
    // Blockfrost answers 404 for an address that has never held anything.
    if (!koios && httpStatusOf(e) === 404) return [];
    throw new Error(`Could not read ${address} from the chain provider, so nothing is decided from it: ${String(e).slice(0, 200)}`);
  }
  if (Number.isNaN(held)) throw new Error(`Could not read ${address} from the chain provider: its answer was not an address listing`);
  if (held !== 0) throw new Error(`The chain provider gave two different answers for ${address}; try again`);
  return [];
}

/** The HTTP status of a Mesh provider's error, which carries it as JSON text: {"data":…,"status":404}. */
function httpStatusOf(e: unknown): number | undefined {
  const text = e instanceof Error ? e.message : typeof e === "string" ? e : undefined;
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as { status?: unknown };
    return typeof parsed.status === "number" ? parsed.status : undefined;
  } catch {
    return undefined;
  }
}
