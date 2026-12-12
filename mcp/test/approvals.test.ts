import { createServer } from "node:http";

import type { PendingCosign } from "agentic-defi-off-chain";
import { describe, expect, it } from "vitest";

import { approvalPosterFromEnv, postApproval } from "../src/approvals.js";

// Intent: a connected agent's co-sign is posted to the app server (approved
// app-core plan: the queue moves into the server). The body below is the
// shape queueRow accepts, not a chain transaction.

const pending: PendingCosign = {
  id: "ab".repeat(32),
  vault: "buyer",
  amount: "1000000",
  fee: "500000",
  unit: "lovelace",
  to: "addr_test1qqqq",
  txHash: "ab".repeat(32),
  partialTx: "84",
  validUntil: 1_700_000_000_000,
  createdAt: 1_700_000_000_000,
};

describe("app approvals poster", () => {
  it("posts the pending body with the bearer token and throws when the server refuses", async () => {
    let seen: { token: string; body: string } | undefined;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seen = { token: req.headers.authorization ?? "", body: Buffer.concat(chunks).toString("utf8") };
        res.writeHead(req.headers.authorization === "Bearer agent-token" ? 201 : 401);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const url = `http://127.0.0.1:${port}/api/approvals`;
    try {
      await postApproval(url, "agent-token", pending);
      expect(seen?.token).toBe("Bearer agent-token");
      expect(JSON.parse(seen?.body ?? "{}")).toMatchObject({ id: pending.id, vault: "buyer" });
      await expect(postApproval(url, "wrong", pending)).rejects.toThrow(/401/);
      expect(approvalPosterFromEnv({})).toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
