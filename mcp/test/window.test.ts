import { describe, expect, it } from "vitest";

import { spendWindow } from "../src/window.js";

// Intent: a connected agent's refill on a fresh local devnet was refused with
// PastHorizon because its 10-minute validity end lay past the ledger's time
// horizon, which Yaci DevKit can place one 300-second safe zone past the tip.
describe("spend window", () => {
  it("stays inside a Yaci DevKit devnet's 300-second safe zone", () => {
    const { spendTtlMs } = spendWindow("yaci");
    expect(spendTtlMs).toBe(240_000);
    expect(spendTtlMs!).toBeLessThan(300_000);
  });

  it("leaves other networks on the library's default window", () => {
    expect(spendWindow("blockfrost")).toEqual({});
  });
});
