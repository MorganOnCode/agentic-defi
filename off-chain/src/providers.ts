// Provider addresses and reads shared by the CLI and the console.

import type { IFetcher, UTxO } from "@meshsdk/core";

/** Demeter's Blockfrost-compatible API, authenticated by the key in the hostname. */
export function demeterUrl(network: "preview" | "preprod" | "mainnet", apiKey: string): string {
  return `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;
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
  let held: number;
  try {
    if (koios) {
      const info = (await p.post("address_info", { _addresses: [address] })) as { utxo_set?: unknown[] }[];
      held = info.reduce((n, i) => n + (i.utxo_set?.length ?? 0), 0);
    } else {
      const page = await p.get(`addresses/${address}/utxos?page=1`);
      held = Array.isArray(page) ? page.length : Number.NaN;
    }
  } catch (e) {
    // Blockfrost answers 404 for an address that has never held anything.
    if (!koios && String(e).includes('"status":404')) return [];
    throw new Error(`Could not read ${address} from the chain provider, so nothing is decided from it: ${String(e).slice(0, 200)}`);
  }
  if (held !== 0) throw new Error(`The chain provider gave two different answers for ${address}; try again`);
  return [];
}
