// A young devnet's ledger refuses a validity end past its time horizon, which
// on Yaci DevKit can be as little as one safe zone (300 one-second slots) past
// the tip, so the library's 10-minute spend window fails about half the time
// there. Four minutes stays inside it and still leaves the owner time to
// co-sign a refill from the app. Other networks keep the library default.
export function spendWindow(providerKind: string): { spendTtlMs?: number } {
  return providerKind === "yaci" ? { spendTtlMs: 240_000 } : {};
}
