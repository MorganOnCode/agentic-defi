// An optional Midnight wallet, read through Midnight's DApp connector API
// (version 4: wallets inject it under `window.midnight`). The console only
// reads the wallet's DUST address and DUST balance, in the browser, to show
// them beside the vault whose link names that address; it asks the wallet to
// sign nothing and sends nothing anywhere.

/** Specks per DUST, the unit the connector reports balances in. */
export const SPECKS_PER_DUST = 1_000_000_000_000_000n;

type MidnightConnected = {
  getDustAddress(): Promise<{ dustAddress: string }>;
  getDustBalance(): Promise<{ balance: bigint; cap: bigint }>;
  hintUsage?(methods: string[]): Promise<void>;
};

type MidnightEntry = { name?: string; apiVersion?: string; connect(networkId: string): Promise<MidnightConnected> };

/** What the connected wallet reported, once. */
export type MidnightReading = {
  name: string;
  /** Its DUST address, bech32m. */
  dustAddress: string;
  /** DUST now and the most its NIGHT can generate, in Specks. */
  balance: bigint;
  cap: bigint;
};

function entries(): Record<string, MidnightEntry> {
  return ((window as unknown as { midnight?: Record<string, MidnightEntry> }).midnight ?? {}) as Record<string, MidnightEntry>;
}

/** Installed Midnight wallets offering the connector's `connect`. */
export function installedMidnightWallets(): string[] {
  return Object.entries(entries())
    .filter(([, w]) => typeof w?.connect === "function")
    .map(([key]) => key);
}

/** Connect to `key` on Midnight's preprod network and read its DUST address and balance. */
export async function readMidnightWallet(key: string): Promise<MidnightReading> {
  const entry = entries()[key];
  if (!entry) throw new Error(`Midnight wallet ${key} not found`);
  const api = await entry.connect("preprod");
  await api.hintUsage?.(["getDustAddress", "getDustBalance"]);
  const [{ dustAddress }, { balance, cap }] = await Promise.all([api.getDustAddress(), api.getDustBalance()]);
  return { name: entry.name ?? key, dustAddress, balance: BigInt(balance), cap: BigInt(cap) };
}

/**
 * Specks as DUST to six places, rounded down: 1.5e15 -> "1.5 DUST". A
 * positive amount below one micro-DUST is shown in Specks, never as 0: a
 * first credit is exactly what someone checking a new link looks for.
 */
export function formatDust(specks: bigint): string {
  const micro = specks / (SPECKS_PER_DUST / 1_000_000n);
  if (micro === 0n && specks > 0n) return `${specks} Specks (under 0.000001 DUST)`;
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} DUST`;
}

/** What Midnight's own indexer says of one Cardano reward address. */
export type MidnightRegistration =
  | { state: "registered"; dustAddress: string | null; generationRate: bigint; currentCapacity: bigint; nightBalance: bigint }
  | { state: "not-registered" }
  | { state: "unavailable"; reason: string };

/**
 * Ask Midnight's preprod indexer, through the console's dev server (which
 * holds any key; see vite.config.ts), whether it has registered `rewardAddress`
 * for DUST. Any failure is "unavailable", never "not registered".
 */
export async function readMidnightRegistration(
  rewardAddress: string,
  fetchFn: typeof fetch = fetch,
): Promise<MidnightRegistration> {
  const query =
    "query($a:[String!]!){dustGenerationStatus(cardanoRewardAddresses:$a){cardanoRewardAddress dustAddress registered nightBalance generationRate currentCapacity}}";
  let res: Response;
  try {
    res = await fetchFn("/midnight-indexer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { a: [rewardAddress] } }),
    });
  } catch (err) {
    return { state: "unavailable", reason: (err as Error).message };
  }
  const body = (await res.json().catch(() => null)) as {
    error?: string;
    errors?: { message: string }[];
    data?: { dustGenerationStatus?: { cardanoRewardAddress: string; dustAddress: string | null; registered: boolean; nightBalance: string; generationRate: string; currentCapacity: string }[] };
  } | null;
  if (!res.ok || !body || body.errors?.length || !body.data?.dustGenerationStatus) {
    const why = body?.error ?? body?.errors?.[0]?.message ?? `the indexer answered ${res.status}`;
    return { state: "unavailable", reason: why };
  }
  const row = body.data.dustGenerationStatus.find((r) => r.cardanoRewardAddress === rewardAddress);
  if (!row) return { state: "unavailable", reason: "the indexer returned no row for this address" };
  if (!row.registered) return { state: "not-registered" };
  return {
    state: "registered",
    dustAddress: row.dustAddress,
    generationRate: BigInt(row.generationRate),
    currentCapacity: BigInt(row.currentCapacity),
    nightBalance: BigInt(row.nightBalance),
  };
}
