import { KoiosProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { addressTxs } from "./history.js";

// The vault history on the keyless Koios provider. Mesh's KoiosProvider sends
// its default order ("desc") to Koios's address_txs, which Koios answers with
// 400; Mesh then returns [] as if the address had no transactions, so the
// trail export and the console's recent spends read nothing on preprod. Here
// the real KoiosProvider runs against Koios's answers as recorded on preprod
// for a demo vault (address_txs and tx_info rows trimmed to the fields Mesh
// reads); only the HTTP transport is replaced.

const VAULT = "addr_test1wr4pwc9qesdek4nqk5d7tyntwqsy6w5f4kvc5hw5xcl2kjg304uph";
const TX_INFO = [
  { tx_hash: "72f6fa05b10c0aea84fae1afdeca3f97cc9801321c81281123b85718088da8cd", block_hash: "795cedb8cdfe22c451c455cbd6160bf11a06f3166afd91b4d51f0fa75c85ff07", absolute_slot: 141272742, tx_block_index: 0, fee: "911646", tx_size: 15855, deposit: "6000000" },
  { tx_hash: "c66321ce621dc33325539d0e48e5c2f617f7c40807ac10b0a7f4a57bdca3907f", block_hash: "7dd8146aa0f3f6676908d422bd6cc974c9f051801cede0fbe6a4ef33024c7cd5", absolute_slot: 141273003, tx_block_index: 0, fee: "586843", tx_size: 1219, deposit: "0" },
];

/** Koios's answers: address_txs refuses any order but a PostgREST one, as preprod.koios.rest does. */
function koiosAsOnPreprod(): KoiosProvider {
  const provider = new KoiosProvider("preprod");
  const http = (provider as unknown as { _axiosInstance: { defaults: { adapter: unknown } } })._axiosInstance;
  http.defaults.adapter = async (config: { url?: string; params?: { order?: string }; data?: string }) => {
    const reply = (status: number, data: unknown) => ({ status, statusText: String(status), data, headers: {}, config });
    if (config.url?.endsWith("address_txs")) {
      const order = config.params?.order;
      if (order !== undefined && !/^[a-z_]+\.(asc|desc)$/.test(order)) {
        throw Object.assign(new Error("Request failed with status code 400"), { response: reply(400, { message: "\"failed to parse order\"" }) });
      }
      return reply(200, TX_INFO.map((t) => ({ tx_hash: t.tx_hash })));
    }
    if (config.url?.endsWith("tx_info")) return reply(200, TX_INFO);
    throw new Error(`unexpected request ${config.url}`);
  };
  return provider;
}

describe("addressTxs on Koios", () => {
  it("reads the vault's transactions although Mesh's default order is refused", async () => {
    const txs = await addressTxs(koiosAsOnPreprod(), VAULT);
    expect(txs.map((t) => [t.hash, t.slot])).toEqual([
      ["72f6fa05b10c0aea84fae1afdeca3f97cc9801321c81281123b85718088da8cd", "141272742"],
      ["c66321ce621dc33325539d0e48e5c2f617f7c40807ac10b0a7f4a57bdca3907f", "141273003"],
    ]);
  });
});
