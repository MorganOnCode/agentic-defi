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

/** Specks as DUST to six places, rounded down: 1.5e15 -> "1.5 DUST". */
export function formatDust(specks: bigint): string {
  const micro = specks / (SPECKS_PER_DUST / 1_000_000n);
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} DUST`;
}
