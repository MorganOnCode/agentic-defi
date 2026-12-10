import { describe, expect, it } from "vitest";

import { trailCsv, trailFileName, trailRows, type VaultSpend } from "./history.js";

// The disbursement trail export: time, transaction, payee, amount, fee,
// budget used and the signatures the rule required.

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
  ownerRequired: true,
};

describe("spend trail", () => {
  it("writes one CSV line per spend under a header", () => {
    expect(trailCsv(trailRows("agent-1", [spend]))).toBe(
      "vault,time,transaction,payee,unit,amount,fee,budgetUsed,signersRequired\r\n" +
        `agent-1,2026-12-10T15:00:00.000Z,${"9f".repeat(32)},addr_test1vz42424242424242424242424242424242424242424242s7p3w6y,lovelace,40000000,1000000,58300000,agent+owner\r\n`,
    );
  });

  it("quotes a cell holding a comma or a quote", () => {
    const csv = trailCsv(trailRows('a,"b"', [{ ...spend, recipients: [], budgetUsed: undefined, ownerRequired: "unknown" }]));
    expect(csv.split("\r\n")[1]).toBe(`"a,""b""",2026-12-10T15:00:00.000Z,${"9f".repeat(32)},undetermined,lovelace,40000000,1000000,,agent; owner unknown`);
  });

  it("keeps a name a spreadsheet would run as a formula as text in CSV, and as given in JSON", () => {
    const rows = trailRows("=HYPERLINK(1)", [spend]);
    expect(trailCsv(rows).split("\r\n")[1]!.startsWith("'=HYPERLINK(1),")).toBe(true);
    expect(rows[0]!.vault).toBe("=HYPERLINK(1)");
  });

  it("makes a file name of any vault name", () => {
    expect(trailFileName("../../etc/passwd")).toBe("trail-.._.._etc_passwd");
    expect(trailFileName("agent-1")).toBe("trail-agent-1");
  });
});
