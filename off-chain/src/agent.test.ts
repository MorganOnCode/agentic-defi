import { describe, expect, it } from "vitest";

import { queueRow } from "./agent.js";

// The co-sign queue's per-row check (the review's pending-row boundary): a
// file whose displayed fields are missing or unshowable is listed as unusable
// on its own, so the CLI, the console and the agent's MCP server can list the
// rest.

const ID = "ab".repeat(32);
const good = {
  id: ID,
  vault: "agent-1",
  amount: "5000000",
  fee: "1000000",
  unit: "lovelace",
  to: "addr_test1vqfloat",
  txHash: ID,
  partialTx: "84a400",
  validUntil: 1_796_932_990_000,
  createdAt: 1_796_932_000_000,
};
const row = (over: Record<string, unknown>) => queueRow(ID, JSON.stringify({ ...good, ...over }));

describe("queueRow", () => {
  it("accepts a well-formed request under its own file id", () => {
    expect(row({}).request).toEqual(good);
  });

  it("marks a row whose shown fields are missing or out of range, and names why", () => {
    expect(row({ unit: undefined }).problem).toBe("malformed asset unit");
    expect(row({ to: undefined }).problem).toBe("missing destination or transaction");
    // Finite, but past the last moment a Date holds (8.64e15 ms).
    expect(row({ validUntil: 8_640_000_000_000_001 }).problem).toBe("malformed expiry");
    expect(row({ validUntil: 8_640_000_000_000_001 }).request).toBeUndefined();
  });
});
