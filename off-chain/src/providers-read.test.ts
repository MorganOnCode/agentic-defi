import { KoiosProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { findNftUtxo } from "./vault.js";

// Mesh's KoiosProvider answers [] when an address read fails, so a provider
// outage read like a vault whose NFT is gone: closed, with nothing to spend
// or feed. A failed read must fail, and only a confirmed empty address reads
// as empty. The real KoiosProvider runs here; only its HTTP transport is
// replaced, answering as preprod.koios.rest does when it is down or when the
// address holds nothing. The vault and its NFT unit are the preprod run's.

const VAULT = "addr_test1wr4pwc9qesdek4nqk5d7tyntwqsy6w5f4kvc5hw5xcl2kjg304uph";
const NFT = "ea1760a0cc1b9b5660b51be5926b70204d3a89ad998a5dd4363eab49" + "7661756c74";

function koios(answer: (url: string) => unknown): KoiosProvider {
  const provider = new KoiosProvider("preprod");
  const http = (provider as unknown as { _axiosInstance: { defaults: { adapter: unknown } } })._axiosInstance;
  http.defaults.adapter = async (config: { url?: string }) => {
    const data = answer(config.url ?? "");
    return { status: 200, statusText: "200", data, headers: {}, config };
  };
  return provider;
}

describe("reading a vault's NFT output", () => {
  it("fails when the provider cannot be reached, instead of reading the vault as gone", async () => {
    const down = koios(() => {
      throw Object.assign(new Error("Request failed with status code 503"), { response: { status: 503, data: "Service Unavailable" } });
    });
    await expect(findNftUtxo(down, VAULT, NFT)).rejects.toThrow(/Could not read addr_test1wr4pwc9q/);
  });

  it("fails when the confirming answer is not a listing of this address", async () => {
    // address_utxos answers nothing; address_info answers 200 with a row that has no utxo_set.
    const malformed = koios((url) => (url.endsWith("address_info") ? [{ address: VAULT, utxo_set: null }] : []));
    await expect(findNftUtxo(malformed, VAULT, NFT)).rejects.toThrow(/not an address listing/);
  });

  it("reads a vault whose address the provider confirms empty as gone", async () => {
    const empty = koios(() => []);
    await expect(findNftUtxo(empty, VAULT, NFT)).resolves.toBeUndefined();
  });
});
