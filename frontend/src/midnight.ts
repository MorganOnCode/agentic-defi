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

/** A preprod reward address: the only argument the dev server's indexer relay takes. */
export const PREPROD_REWARD_ADDRESS = /^stake_test1[02-9ac-hj-np-z]{50,60}$/;

/**
 * The one indexer request the console makes, built by the dev server: the
 * argument type is the one Midnight's v4 schema declares for
 * `dustGenerationStatus` (midnight-indexer, indexer-api/graphql/schema-v4.graphql).
 */
export function registrationRequest(rewardAddress: string): string {
  if (!PREPROD_REWARD_ADDRESS.test(rewardAddress)) throw new Error("not a preprod reward address");
  return JSON.stringify({
    query:
      "query($a:[CardanoRewardAddress!]!){dustGenerationStatus(cardanoRewardAddresses:$a){cardanoRewardAddress dustAddress registered nightBalance generationRate currentCapacity}}",
    variables: { a: [rewardAddress] },
  });
}

const DIGITS = /^[0-9]+$/;

/**
 * Ask Midnight's preprod indexer, through the console's dev server (which
 * holds any key and builds the query; see vite.config.ts), whether it has
 * registered `rewardAddress` for DUST. A failure, a timeout or a reply of
 * any other shape is "unavailable", never "not registered".
 */
export async function readMidnightRegistration(
  rewardAddress: string,
  fetchFn: typeof fetch = fetch,
): Promise<MidnightRegistration> {
  const unavailable = (reason: string): MidnightRegistration => ({ state: "unavailable", reason });
  let res: Response;
  let body: unknown;
  try {
    res = await fetchFn(`/midnight-indexer?reward=${encodeURIComponent(rewardAddress)}`, { signal: AbortSignal.timeout(15_000) });
    body = await res.json();
  } catch (err) {
    return unavailable((err as Error).message);
  }
  const b = body as { error?: unknown; errors?: { message?: unknown }[]; data?: { dustGenerationStatus?: unknown } } | null;
  if (!res.ok || !b || (Array.isArray(b.errors) && b.errors.length > 0)) {
    const why = typeof b?.error === "string" ? b.error : typeof b?.errors?.[0]?.message === "string" ? (b.errors[0]!.message as string) : `the indexer answered ${res.status}`;
    return unavailable(why);
  }
  const rows = b.data?.dustGenerationStatus;
  if (!Array.isArray(rows)) return unavailable("the indexer's reply has no status list");
  const row = rows.find((r) => (r as { cardanoRewardAddress?: unknown })?.cardanoRewardAddress === rewardAddress) as Record<string, unknown> | undefined;
  if (!row) return unavailable("the indexer returned no row for this address");
  if (typeof row.registered !== "boolean") return unavailable("the indexer's row has no registered flag");
  if (!row.registered) return { state: "not-registered" };
  const { dustAddress, nightBalance, generationRate, currentCapacity } = row;
  if (!(dustAddress === null || typeof dustAddress === "string")) return unavailable("the indexer's DUST address is malformed");
  for (const v of [nightBalance, generationRate, currentCapacity]) {
    if (typeof v !== "string" || !DIGITS.test(v)) return unavailable("the indexer's amounts are malformed");
  }
  return {
    state: "registered",
    dustAddress: dustAddress as string | null,
    generationRate: BigInt(generationRate as string),
    currentCapacity: BigInt(currentCapacity as string),
    nightBalance: BigInt(nightBalance as string),
  };
}
