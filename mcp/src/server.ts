import { type AgentClient, chainTime, type PayResult, type QueueRow, type RefillResult } from "agentic-defi-off-chain";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

// The vault's agent side as MCP tools. The server holds only the agent's key:
// every limit is enforced on chain by the vault, so a model that calls these
// tools can spend no more than the vault lets the key spend, and a refill
// above the co-sign amount waits for the owner.

/** Amounts cross the protocol as decimal strings of the budget asset's smallest unit. */
const units = z.string().regex(/^[0-9]+$/, "a whole number of the budget asset's smallest unit (lovelace for ADA)");

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }],
});

async function guarded(run: () => Promise<unknown>) {
  try {
    return text(await run());
  } catch (e) {
    return { ...text({ error: e instanceof Error ? e.message : String(e) }), isError: true };
  }
}

function refillView(r: RefillResult) {
  return r.status === "submitted"
    ? { status: "submitted", txHash: r.txHash, amount: r.amount, protocolFee: r.fee, networkFee: r.networkFee }
    : { status: "needs-cosign", pendingId: r.pending.id, note: "Above the co-sign amount: the owner must approve this refill before it is sent." };
}

const UNCONFIRMED =
  "The refill was sent but was not seen in a block in time. Do not refill or pay again: check vault_budget later; once the refill shows, pay.";

function payView(r: PayResult) {
  if (r.status === "refill-unconfirmed") {
    return { status: "refill-unconfirmed", refill: { ...refillView(r.refill), ready: "unknown" }, note: UNCONFIRMED, reason: r.reason };
  }
  return r.status === "paid"
    ? { status: "paid", txHash: r.txHash, refill: r.refill ? refillView(r.refill) : undefined }
    : {
        status: "needs-cosign",
        pendingId: r.pending.id,
        note: "The float needs a refill above the co-sign amount; call vault_pay again once the owner has approved it.",
      };
}

/**
 * An MCP server over one agent client. `wait` resolves once a refill can be
 * read at the float's and the vault's addresses; vault_refill and vault_pay
 * wait for a refill before answering or paying from the float.
 * `pending` reads the owner's co-sign queue, the one `onCosign` writes to,
 * each file checked on its own (readPendingQueue in the off-chain package).
 */
export function vaultServer(
  client: AgentClient,
  wait: (txHash: string) => Promise<void>,
  pending: () => Promise<QueueRow[]>,
): McpServer {
  const server = new McpServer({ name: "agent-vault", version: "0.0.0" });
  const d = client.vault.deployment;

  server.registerTool(
    "vault_budget",
    {
      title: "Check the vault budget",
      description:
        `The budget of vault ${d.name}: what is left to spend this period and when the period ends, what the float ` +
        "holds, the co-sign amount, when the key expires, and whether the owner has frozen the fleet. Amounts are in " +
        "the budget asset's smallest unit (lovelace for ADA).",
      inputSchema: {},
    },
    async () =>
      guarded(async () => {
        const s = await client.status();
        return {
          ...s,
          cosignAbove: d.cosignAbove,
          periodEndsAt: new Date(s.periodEndsAt).toISOString(),
          expiresAt: new Date(s.expiresAt).toISOString(),
        };
      }),
  );

  server.registerTool(
    "vault_refill",
    {
      title: "Refill the float",
      description:
        "Move an amount of the budget asset from the vault to the agent's float, paying the protocol fee. The vault " +
        "refuses more than the budget left; above the co-sign amount the refill waits for the owner's approval. A " +
        "refill sent returns once it is in a block.",
      inputSchema: { amount: units },
    },
    async ({ amount }) =>
      guarded(async () => {
        const r = await client.requestRefill(BigInt(amount));
        // The refill pays its network fee from the float: until it is in a
        // block, a vault_pay built from the float can pick the same input and
        // the ledger refuses one of them, and vault_budget reads the old state.
        if (r.status === "submitted") {
          try {
            await wait(r.txHash);
          } catch (err) {
            return { ...refillView(r), ready: "unknown", note: UNCONFIRMED, reason: err instanceof Error ? err.message : String(err) };
          }
        }
        return refillView(r);
      }),
  );

  server.registerTool(
    "vault_pay",
    {
      title: "Pay a seller",
      description:
        "Pay an address an amount of the budget asset from the float, refilling the float from the vault first when " +
        "it holds too little. A payment the budget left cannot cover is refused before any refill.",
      inputSchema: { to: z.string().min(1).describe("The seller's address on this network"), amount: units },
    },
    async ({ to, amount }) => guarded(async () => payView(await client.pay(to, BigInt(amount), wait))),
  );

  server.registerTool(
    "vault_pending",
    {
      title: "List refills waiting for the owner",
      description:
        `The refills of vault ${d.name} waiting for the owner's co-sign: each one's id, amount, protocol fee and ` +
        "the time it stays valid until. An expired one is never sent; ask again with vault_refill. Queue files " +
        "that cannot be read or name another transaction are listed apart, by file name, and are never co-signed.",
      inputSchema: {},
    },
    async () =>
      guarded(async () => {
        const now = await chainTime(client.vault.input.provider);
        const rows = (await pending()).filter((r) => r.vault === undefined || r.vault === d.name);
        return {
          pending: rows.flatMap(({ id, request: p }) =>
            p
              ? [
                  {
                    pendingId: id,
                    amount: p.amount,
                    protocolFee: p.fee,
                    unit: p.unit,
                    to: p.to,
                    validUntil: new Date(p.validUntil).toISOString(),
                    expired: now >= p.validUntil,
                  },
                ]
              : [],
          ),
          unusable: rows.filter((r) => !r.request).map(({ id, problem }) => ({ file: id, problem })),
        };
      }),
  );

  return server;
}
