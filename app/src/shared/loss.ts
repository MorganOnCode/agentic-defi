import { lossLimit, type BudgetState, type VaultDeployment } from "agentic-defi-off-chain";

// The budget form and the server both call this, so the number on the form
// is the same function the vault uses. Inputs are whole ADA and hours, the
// units the form collects; the chain counts lovelace and milliseconds.

const ADA = 1_000_000n;
const HOUR = 3_600_000;

export type LossPreviewInput = {
  maxSpendAda: number;
  periodHours: number;
  expiryDays: number;
  floatAda: number;
  /** POSIX ms the preview is computed at. The form passes the clock it shows. */
  now: number;
};

export function previewLossLimit(input: LossPreviewInput): bigint {
  if (!Number.isFinite(input.now)) throw new Error("now must be a time in milliseconds");
  const maxSpend = adaToLovelace(input.maxSpendAda, "budget");
  const float = adaToLovelace(input.floatAda, "float");
  const periodHours = whole(input.periodHours, "period");
  const expiryDays = whole(input.expiryDays, "expiry");
  if (periodHours < 1) throw new Error("period must be at least 1 hour");
  if (expiryDays < 1) throw new Error("expiry must be at least 1 day");
  const interval = periodHours * HOUR;
  const vault = {
    expiresAt: input.now + expiryDays * 24 * HOUR,
    interval,
    maxSpend,
  } as VaultDeployment;
  const state: BudgetState = { period: 0, accSpend: 0n };
  return lossLimit(vault, state, input.now, float);
}

function whole(n: number, name: string): number {
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number`);
  return n;
}

function adaToLovelace(ada: number, name: string): bigint {
  if (!Number.isFinite(ada) || ada < 0) throw new Error(`${name} must be a number of ADA, zero or more`);
  const lovelace = Math.round(ada * 1_000_000);
  if (Math.abs(ada * 1_000_000 - lovelace) > 1e-6) throw new Error(`${name} has more than 6 decimal places`);
  return BigInt(lovelace);
}

export function lovelaceToAda(lovelace: bigint): string {
  const sign = lovelace < 0n ? "-" : "";
  const abs = lovelace < 0n ? -lovelace : lovelace;
  const wholeAda = abs / ADA;
  const frac = (abs % ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${wholeAda.toString()}${frac ? `.${frac}` : ""}`;
}
