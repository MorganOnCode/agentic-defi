import { networkConfig, serializeData } from "@meshsdk/core";
import { walletDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { bundledBlueprint, hasBundledBlueprint } from "./blueprint.js";
import { parseDeployment, serializeDeployment } from "./deployment.js";
import {
  ADA_BUDGET,
  AGENT_RULE_FIELDS,
  decodeBudgetState,
  feeOwed,
  lossLimit,
  proposalWindow,
  spenderScriptsOf,
  vaultDatum,
  type VaultContext,
  type VaultDeployment,
  withReferenceScripts,
} from "./vault.js";

// Offline checks of the vault client against spec/agent-vault.md. No chain.

const ADA = 1_000_000n;
const DAY = 86_400_000;

const ctx: VaultContext = {
  fleet: {
    seedUtxo: { txHash: "11".repeat(32), outputIndex: 0 },
    authKeyHash: "0e".repeat(28),
    applyDelay: 0,
  },
  protocol: {
    seedUtxo: { txHash: "22".repeat(32), outputIndex: 1 },
    authKeyHash: "7e".repeat(28),
    applyDelay: DAY,
  },
};

// The spec's example: 50 ADA a day, 7-day key, co-sign above 20 ADA.
const t0 = 1_796_860_800_000; // a UTC midnight, so t0 starts a period
const vault: VaultDeployment = {
  name: "example",
  seedUtxo: { txHash: "33".repeat(32), outputIndex: 2 },
  owner: "0e".repeat(28),
  agent: "a1".repeat(28),
  float: "addr_test1vz42424242424242424242424242424242424242424242s7p3w6y",
  expiresAt: t0 + 7 * DAY,
  budget: ADA_BUDGET,
  interval: DAY,
  maxSpend: 50n * ADA,
  cosignAbove: 20n * ADA,
  sellers: [],
  treasury: "addr_test1vz42424242424242424242424242424242424242424242s7p3w6y",
  maxTxFee: 3n * ADA,
};

describe("agent rule parameter", () => {
  it.runIf(hasBundledBlueprint())("encodes fields in the blueprint's AgentRule order", () => {
    const definitions = bundledBlueprint!.definitions as Record<string, { anyOf: { fields: { title: string }[] }[] }>;
    const schema = definitions["agent_vault/rule/AgentRule"];
    expect(schema?.anyOf[0]?.fields.map((f) => f.title)).toEqual([...AGENT_RULE_FIELDS]);
  });
});

describe("protocol fee (spec: rule 4)", () => {
  const usdm = { policyId: "c0".repeat(28), assetName: "5553444d" };
  const fee = { treasury: vault.treasury, rateBps: 50, floor: 500_000n, tokenFloors: [] };

  it("charges the floor when the rate is below it", () => {
    // 0.5% of 10 ADA is 0.05 ADA, under the 0.5 ADA floor.
    expect(feeOwed(10n * ADA, fee, ADA_BUDGET)).toBe(500_000n);
  });

  it("charges the rate, rounded up, when it is above the floor", () => {
    // 0.5% of 333.333333 ADA is 1.666666665 ADA, rounded up to the lovelace.
    expect(feeOwed(333_333_333n, fee, ADA_BUDGET)).toBe(1_666_667n);
  });

  it("charges a token budget the rate in the token, with no ADA floor", () => {
    // 0.5% of 40 USDM (6 decimals) is 0.2 USDM; the 0.5 ADA floor is for ADA vaults.
    expect(feeOwed(40_000_000n, fee, usdm)).toBe(200_000n);
  });

  it("charges a token budget its own floor when the rate is below it", () => {
    // A 1 USDM floor is above 0.5% of 40 USDM (0.2 USDM).
    const withFloor = { ...fee, tokenFloors: [{ unit: "c0".repeat(28) + "5553444d", floor: 1_000_000n }] };
    expect(feeOwed(40_000_000n, withFloor, usdm)).toBe(1_000_000n);
  });
});

describe("loss limit (spec: threat model)", () => {
  it("is the float plus the budget of every period left before expiry", () => {
    // 10 ADA float, 50 ADA a day for 7 days: 360 ADA, as the spec states.
    expect(lossLimit(vault, { period: 0, accSpend: 0n }, t0, 10n * ADA)).toBe(360n * ADA);
  });

  it("counts only what is left of the current period", () => {
    // 10 ADA float + 20 ADA left today + 6 more days at 50 ADA.
    const state = { period: t0 + DAY, accSpend: 30n * ADA };
    expect(lossLimit(vault, state, t0 + 1000, 10n * ADA)).toBe(330n * ADA);
  });

  it("counts every period the key touches when it is issued mid-period", () => {
    // Issued at noon: the 7-day key ends at noon on day 8, so it touches 8
    // daily periods: 10 ADA float + 8 x 50 ADA (spec: threat model).
    const noon = t0 + DAY / 2;
    const midPeriod = { ...vault, expiresAt: noon + 7 * DAY };
    expect(lossLimit(midPeriod, { period: 0, accSpend: 0n }, noon, 10n * ADA)).toBe(410n * ADA);
  });

  it("is only the float once the key has expired", () => {
    expect(lossLimit(vault, { period: 0, accSpend: 0n }, vault.expiresAt, 10n * ADA)).toBe(10n * ADA);
  });
});

describe.runIf(hasBundledBlueprint())("vault datum", () => {
  it("reads back the budget state the client writes", () => {
    const state = { period: t0 + DAY, accSpend: 11_300_000n };
    const cbor = serializeData(walletDatumToData(vaultDatum(vault, ctx, state)), "Mesh");
    const ruleHash = vaultDatum(vault, ctx, state).spenders[0]!.scriptHash;
    expect(decodeBudgetState(cbor, ruleHash)).toEqual(state);
  });

  // A token vault's floor cap is a script parameter, so reading the record
  // back must give the same vault script.
  it("keeps a token vault's script after the deployment record is saved and read back", () => {
    const tokenVault: VaultDeployment = {
      ...vault,
      budget: { policyId: "55".repeat(28), assetName: "555344" },
      maxTokenFloor: 250_000n,
    };
    const record = { network: "preprod", protocol: { ...ctx.protocol, treasury: vault.treasury }, fleet: ctx.fleet, vaults: [tokenVault], txs: [] };
    const back = parseDeployment(serializeDeployment(record)).vaults[0]!;
    expect(back.maxTokenFloor).toBe(250_000n);
    expect(spenderScriptsOf(back, ctx).rule.code).toBe(spenderScriptsOf(tokenVault, ctx).rule.code);
  });

  it("points scripts with a reference output at it and leaves the rest attached", () => {
    const s = spenderScriptsOf(vault, ctx);
    const datum = vaultDatum(vault, ctx, { period: 0, accSpend: 0n });
    const ruleHash = datum.spenders[0]!.scriptHash;
    const feeCapHash = datum.spenders[2]!.scriptHash;
    const part = [
      { type: "attached", version: "V3", cbor: s.rule.code, scriptHash: ruleHash },
      { type: "attached", version: "V3", cbor: s.feeCap.code, scriptHash: feeCapHash },
    ];
    const out = withReferenceScripts(part as never, {
      [ruleHash]: { txHash: "44".repeat(32), outputIndex: 1 },
    }) as unknown as Record<string, unknown>[];
    expect(out[0]).toEqual({
      type: "reference",
      input: { transaction_id: "44".repeat(32), index: 1 },
      version: "V3",
      scriptHash: ruleHash,
    });
    expect(out[1]).toEqual(part[1]);
  });
});

describe("Settings proposal window", () => {
  // The hosted console's Freeze every agent press on preprod: pressed at
  // 07:49:42 UTC with the latest block at 07:49:14; the next block came at
  // 07:50:40. A window of 60 s from the latest block ended at 07:50:14, so the
  // proposal expired in the mempool and never landed.
  const latestBlock = Date.UTC(2026, 11, 12, 7, 49, 14);
  const pressed = Date.UTC(2026, 11, 12, 7, 49, 42);
  const nextBlock = Date.UTC(2026, 11, 12, 7, 50, 40);

  it("keeps that press's proposal on preprod valid until the next block", () => {
    const w = proposalWindow("preprod", latestBlock, pressed);
    expect(w.validFrom).toBe(latestBlock);
    expect(w.validFrom + w.ttlMs).toBe(Date.UTC(2026, 11, 12, 7, 52, 42));
    expect(w.validFrom + w.ttlMs).toBeGreaterThan(nextBlock);
  });

  it("gives Mesh's resolved preprod config the same window as the name", () => {
    // 28 s from the latest block to the press, then the 180 s window.
    expect(proposalWindow(networkConfig("preprod"), latestBlock, pressed)).toEqual({ validFrom: latestBlock, ttlMs: 208_000 });
  });

  it("starts at the latest block when the clock is behind the chain", () => {
    const w = proposalWindow("preprod", latestBlock, latestBlock - 30_000);
    expect(w).toEqual({ validFrom: latestBlock, ttlMs: 180_000 });
  });

  it("starts at most five minutes after the latest block when the clock is far ahead", () => {
    const w = proposalWindow("preprod", latestBlock, latestBlock + 3_600_000);
    expect(w).toEqual({ validFrom: latestBlock, ttlMs: 480_000 });
  });

  // Only preprod was asked for: elsewhere a freeze keeps applying as soon as
  // before, 60 s from the latest block, whatever the clock says.
  it("keeps the 60 s window from the latest block on other networks", () => {
    expect(proposalWindow("preview", latestBlock, pressed)).toEqual({ validFrom: latestBlock, ttlMs: 60_000 });
    expect(proposalWindow("mainnet", latestBlock, pressed)).toEqual({ validFrom: latestBlock, ttlMs: 60_000 });
    expect(proposalWindow(networkConfig("preview"), latestBlock, pressed)).toEqual({ validFrom: latestBlock, ttlMs: 60_000 });
  });
});
