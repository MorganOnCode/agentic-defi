import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgentClient } from "agentic-defi-off-chain";
import { describe, expect, it } from "vitest";

import { vaultServer } from "../src/server.js";

// A refill that was sent but not seen in a block before the wait gave up may
// still land: the agent must get its transaction id and a warning not to
// refill or pay again, not an error that invites a second fee-paying refill.
// The agent client stands in for one whose refill was accepted by the node,
// with the preprod run's refill id and fees; the wait gives up as it does
// after its timeout.

const REFILL = "0b15b95efadb18b6ed835f11483d0e7e30ce05684b4670274f0699a246da1d0c";

describe("vault_refill when the refill is not seen in time", () => {
  it("answers with the sent refill's id and readiness unknown", async () => {
    const client = {
      vault: { deployment: { name: "agent-1", cosignAbove: 10_000_000n } },
      requestRefill: async (amount: bigint) => ({ status: "submitted", txHash: REFILL, amount, fee: 1_137_840n, networkFee: 735_513n }),
    } as unknown as AgentClient;
    const server = vaultServer(
      client,
      async (hash) => {
        throw new Error(`tx ${hash} was not confirmed in time`);
      },
      async () => [],
    );
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const mcp = new Client({ name: "receipt-test", version: "0.0.0" });
    await mcp.connect(clientSide);
    const r = (await mcp.callTool({ name: "vault_refill", arguments: { amount: "2000000" } })) as { content: { text: string }[]; isError?: boolean };
    expect(r.isError).not.toBe(true);
    expect(JSON.parse(r.content[0]!.text)).toMatchObject({ status: "submitted", txHash: REFILL, amount: "2000000", ready: "unknown" });
    await mcp.close();
  });
});
