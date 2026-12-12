import type { PendingCosign } from "agentic-defi-off-chain";

export type Account = { id: string; address: string; paymentKeyHash: string; email: string | null };

export type Config = {
  product: string;
  network: string;
  networkId: number;
  chainWrites: boolean;
  reason: string;
  indexerUrl: string | null;
  priceUsdPerAgent: number;
};

export type Agent = { id: string; name: string; keyHash: string; floatAddress: string; createdAt: string; kind: "connected" };

export type Approval = {
  id: string;
  agentId: string;
  status: string;
  submittedTx: string | null;
  createdAt: string;
  request: PendingCosign;
};

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body;
}

