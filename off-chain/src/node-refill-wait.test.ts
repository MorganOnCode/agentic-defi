import { afterEach, describe, expect, it, vi } from "vitest";

import { type ChainProvider, waitForRefill } from "./node.js";

// On preprod, an MCP payment sent right after a refill spent the same float
// input and the ledger refused it: the refill was served by its transaction
// before the float's address listed its outputs. A refill counts as landed
// only once both addresses it pays list it. The provider below answers as a
// public indexer does while its address index lags; the refill, vault and
// float are the preprod run's.

const REFILL = "0b15b95efadb18b6ed835f11483d0e7e30ce05684b4670274f0699a246da1d0c";
const VAULT = "addr_test1wr4pwc9qesdek4nqk5d7tyntwqsy6w5f4kvc5hw5xcl2kjg304uph";
const FLOAT = "addr_test1qqxxp29fthrwj3xfx49tyzduxrwdr3r3w5ynaygs944vlef4supk404deq32gdyun7m9vxhgcd6q27pjv62q08y0heyqw9mzvv";

function laggingIndexer(indexed: Set<string>): ChainProvider {
  const utxo = (address: string, index: number) => ({ input: { txHash: REFILL, outputIndex: index }, output: { address, amount: [] } });
  return {
    fetchUTxOs: async (hash: string) => (hash === REFILL ? [utxo(FLOAT, 1), utxo(VAULT, 3)] : []),
    fetchAddressUTxOs: async (address: string) => (indexed.has(address) ? [utxo(address, address === FLOAT ? 1 : 3)] : []),
  } as unknown as ChainProvider;
}

afterEach(() => vi.useRealTimers());

describe("waiting for a refill", () => {
  for (const [lagging, other] of [[FLOAT, VAULT], [VAULT, FLOAT]] as const) {
    it(`waits while the ${lagging === FLOAT ? "float's" : "vault's"} address does not list the refill yet`, async () => {
      vi.useFakeTimers();
      const indexed = new Set<string>([other]);
      let landed = false;
      const waiting = waitForRefill(laggingIndexer(indexed), REFILL, { address: VAULT, deployment: { float: FLOAT } }).then(() => {
        landed = true;
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(landed).toBe(false);
      indexed.add(lagging);
      await vi.advanceTimersByTimeAsync(10_000);
      await waiting;
      expect(landed).toBe(true);
    });
  }
});
