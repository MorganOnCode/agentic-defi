import { describe, expect, it } from "vitest";

import { trailCsv, trailFileName, trailFiles, trailRows, type VaultHistory, type VaultSpend } from "./history.js";

// The disbursement trail export: time, transaction, payee, amount, fee,
// budget used, who signed and how that was read, and whether the history
// read was complete.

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
  signedBy: ["agent", "owner"],
  signedFrom: "witnesses",
};
const history = (spends: VaultSpend[], complete = true): VaultHistory => ({ spends, complete, gaps: complete ? [] : ["a gap"] });

describe("spend trail", () => {
  it("writes one CSV line per spend under a header", () => {
    expect(trailCsv(trailRows("agent-1", history([spend])))).toBe(
      "vault,time,transaction,payee,unit,amount,fee,budgetUsed,signedBy,signedFrom,historyComplete\r\n" +
        `agent-1,2026-12-10T15:00:00.000Z,${"9f".repeat(32)},addr_test1vz42424242424242424242424242424242424242424242s7p3w6y,lovelace,40000000,1000000,58300000,agent+owner,witnesses,yes\r\n`,
    );
  });

  it("leaves what could not be read empty or unknown, and marks an incomplete history on every row", () => {
    const unread = { ...spend, recipients: [], outflow: undefined, payout: undefined, budgetUsed: undefined, signedBy: "unknown" as const, signedFrom: undefined };
    const csv = trailCsv(trailRows('a,"b"', history([unread], false)));
    expect(csv.split("\r\n")[1]).toBe(`"a,""b""",2026-12-10T15:00:00.000Z,${"9f".repeat(32)},undetermined,lovelace,,1000000,,unknown,,no`);
  });

  it("keeps a name a spreadsheet would run as a formula as text in CSV, and as given in JSON", () => {
    const rows = trailRows("=HYPERLINK(1)", history([spend]));
    expect(trailCsv(rows).split("\r\n")[1]!.startsWith("'=HYPERLINK(1),")).toBe(true);
    expect(rows[0]!.vault).toBe("=HYPERLINK(1)");
  });

  it("makes a file name of any vault name, distinct for names that change to the same text", () => {
    expect(trailFileName("agent-1")).toBe("trail-agent-1");
    expect(trailFileName("../../etc/passwd")).toMatch(/^trail-\.\._\.\._etc_passwd~[0-9a-f]{8}$/);
    expect(trailFileName("team A")).not.toBe(trailFileName("team_A"));
    expect(trailFileName("team_A")).toBe("trail-team_A");
    // A vault named after another's changed file name still gets its own file.
    const changed = trailFileName("team A");
    expect(trailFileName(changed.slice("trail-".length))).not.toBe(changed);
  });

  it("writes no CSV for an incomplete reading with no rows, and says so in the JSON", () => {
    const unchecked = trailFiles("agent-1", history([], false));
    expect(unchecked.csv).toBeUndefined();
    expect(JSON.parse(unchecked.json)).toEqual({ vault: "agent-1", complete: false, gaps: ["a gap"], rows: [] });
    expect(trailFiles("agent-1", history([], true)).csv).toBe(
      "vault,time,transaction,payee,unit,amount,fee,budgetUsed,signedBy,signedFrom,historyComplete\r\n",
    );
  });
});
