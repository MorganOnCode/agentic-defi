const BIGINT_FIELDS = new Set(["maxSpend", "maxTokenFloor", "cosignAbove", "maxTxFee", "floor"]);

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
  vault?: string;
  amount?: string;
  fee?: string;
  unit?: string;
  validUntil?: number;
  partialTx?: string;
  status: string;
  txHash: string | null;
  createdAt: string;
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

export function revive<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (k, v) => (BIGINT_FIELDS.has(k) && typeof v === "string" ? BigInt(v) : v)) as T;
}

export function wire(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}
