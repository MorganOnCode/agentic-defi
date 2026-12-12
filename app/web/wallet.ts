type Cip30 = {
  enable(): Promise<{
    getChangeAddress(): Promise<string>;
    signData(address: string, payload: string): Promise<{ signature: string; key: string }>;
    signTx(tx: string, partial?: boolean): Promise<string>;
  }>;
};

function entries(): Record<string, Cip30> {
  return ((window as unknown as { cardano?: Record<string, Cip30> }).cardano ?? {}) as Record<string, Cip30>;
}

export function installedWallets(): string[] {
  return Object.entries(entries())
    .filter(([, w]) => typeof w?.enable === "function")
    .map(([name]) => name);
}

export async function enableWallet(name: string): Promise<Cip30> {
  const entry = entries()[name];
  if (!entry) throw new Error(`Wallet ${name} is not installed`);
  return entry;
}
