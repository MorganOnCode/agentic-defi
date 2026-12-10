import { describe, expect, it } from "vitest";

import { trailCsv, trailRows, type VaultSpend } from "./history.js";

// The disbursement trail export (the captain's HACK-9 change 3: time,
// transaction, payee, amount, fee, budget used, who signed).

const spend: VaultSpend = {
  txHash: "9f".repeat(32),
  time: Date.UTC(2026, 11, 10, 15, 0, 0),
  unit: "lovelace",
  outflow: 41_000_000n,
  payout: 40_000_000n,
  recipients: ["addr_test1vz42424242424242424242424242424242424242424242s7p3w6y"],
  fee: 1_000_000n,
  feeCarrierLovelace: 0n,
  budgetUsed: 58_300_000n,
  signers: ["agent", "owner"],
};

describe("spend trail", () => {
  it("writes one CSV line per spend under a header", () => {
    expect(trailCsv(trailRows("agent-1", [spend]))).toBe(
      "vault,time,transaction,payee,unit,amount,fee,budgetUsed,signedBy\r\n" +
        `agent-1,2026-12-10T15:00:00.000Z,${"9f".repeat(32)},addr_test1vz42424242424242424242424242424242424242424242s7p3w6y,lovelace,40000000,1000000,58300000,agent+owner\r\n`,
    );
  });

  it("quotes a cell holding a comma or a quote", () => {
    const csv = trailCsv(trailRows('a,"b"', [{ ...spend, recipients: [], budgetUsed: undefined, signers: ["agent"] }]));
    expect(csv.split("\r\n")[1]).toBe(`"a,""b""",2026-12-10T15:00:00.000Z,${"9f".repeat(32)},joint spend,lovelace,40000000,1000000,,agent`);
  });
});
