import {
  applyParamsToScript,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  type Asset,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IEvaluator,
  type IFetcher,
  mConStr0,
  type NetworkInput,
  minCoin,
  networkConfig,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  serializeRewardAddress,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  addressToData,
  applyParts,
  credentialToData,
  feeCapScript,
  fullRecipientAllowListScript,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  walletCloseParts,
  walletConfigToData,
  walletDepositParts,
  walletMintParts,
  walletDatumToData,
  walletSpendParts,
  walletUpdatePermissionsParts,
  type WalletDatum,
} from "@contracts-library/meshjs";

import { readAddressUTxOs } from "./providers.js";
import { bundledBlueprint, findValidator } from "./blueprint.js";

// The agent vault (devex-hackathon): one ContractsLibrary smart wallet per
// agent, guarded by the library's recipient allow-list and fee cap and by this
// project's own `agent_rule` (budget per period, agent key and expiry, owner
// co-sign, protocol fee). See ../../spec/agent-vault.md.
//
// Browser-safe: no Node-only imports. Every builder returns an UNSIGNED
// BuiltTx; the caller signs (`built.sign()`) and submits (`built.submit()`).

/** Hex name of every vault's identifying NFT ("vault"). */
export const VAULT_TOKEN_NAME = "7661756c74";

/** Highest fee rate and floor the on-chain rule accepts (see rule.ak). */
export const MAX_RATE_BPS = 100;
export const MAX_FLOOR_LOVELACE = 1_000_000n;

/** How long an agent spend stays valid, at most. */
export const SPEND_TTL_MS = 10 * 60_000;

/** How long a Settings proposal stays valid by default; apply waits for it to end. */
export const PROPOSE_TTL_MS = 60_000;

/**
 * How long a Settings proposal stays valid on preprod by default, counted
 * from when it is built; apply waits for it to end. Preprod makes a block
 * every 20 s on average but goes 60 s without one about one time in twenty,
 * and 180 s about one time in ten thousand (each 1 s slot has a 5% chance of
 * a block), so a shorter window can expire in the mempool before any block
 * takes it. Other networks keep PROPOSE_TTL_MS from the latest block, so an
 * owner's freeze there applies as soon as before.
 */
export const PREPROD_PROPOSE_TTL_MS = 180_000;

/**
 * The most a preprod proposal's window may start after the latest block's
 * time. A clock set ahead would otherwise push the window, and so the apply,
 * that far into the future. The cost: when the provider's latest block is
 * older than this plus the window, the proposal has already expired and the
 * node refuses it.
 */
export const MAX_PROPOSE_CLOCK_LEAD_MS = 5 * 60_000;

/**
 * Validity of a Settings proposal, valid from the latest block's time, which
 * the node has already passed. On preprod it ends `ttlMs` (default
 * PREPROD_PROPOSE_TTL_MS) after the clock: counting from the latest block
 * instead shortens the window by however long ago that block was, before the
 * wait for the next block even starts. The Settings validator reads only the
 * upper bound (spend.ak in ContractsLibrary), so the lower bound may lie in
 * the past. A clock behind the chain starts the window at the block's time.
 * Elsewhere it ends `ttlMs` (default PROPOSE_TTL_MS) after the latest block.
 */
export function proposalWindow(
  network: NetworkInput,
  blockTime: number,
  clock: number,
  ttlMs?: number,
): { validFrom: number; ttlMs: number } {
  // The name "preprod" or Mesh's resolved preprod config (magic 1) alike.
  const config = networkConfig(network);
  if (config.name !== "preprod" || config.magic !== 1) return { validFrom: blockTime, ttlMs: ttlMs ?? PROPOSE_TTL_MS };
  const start = Math.min(Math.max(blockTime, clock), blockTime + MAX_PROPOSE_CLOCK_LEAD_MS);
  return { validFrom: blockTime, ttlMs: start - blockTime + (ttlMs ?? PREPROD_PROPOSE_TTL_MS) };
}

/** A Settings instance this project launched: enough to re-derive its script. */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/** The protocol's fee, as the protocol Settings instance holds it. */
export type FeeConfig = {
  /** Bech32 treasury address. */
  treasury: string;
  /** Basis points: 100 = 1%. */
  rateBps: number;
  /** Floor for ADA vaults, in lovelace. */
  floor: bigint;
  /** Floors for token vaults, each in its token's units (`unit` is policy id + asset name). */
  tokenFloors: { unit: string; floor: bigint }[];
};

/** The budget asset: `{ policyId: "", assetName: "" }` is ADA. */
export type BudgetAsset = { policyId: string; assetName: string };

export const ADA_BUDGET: BudgetAsset = { policyId: "", assetName: "" };

/** Everything that fixes one vault: its wallet and its rule's parameters. */
export type VaultDeployment = {
  /** A label for people; not on-chain. */
  name: string;
  /** The one-shot seed UTxO that parameterises the wallet. */
  seedUtxo: { txHash: string; outputIndex: number };
  /** Owner (admin) payment key hash. */
  owner: string;
  /** Agent payment key hash; signs every spend. */
  agent: string;
  /** Agent's float address: refills go here, and it pays the network fees. */
  float: string;
  /** POSIX ms after which the agent key cannot spend. */
  expiresAt: number;
  budget: BudgetAsset;
  /** Period length in ms. */
  interval: number;
  /** Most of the budget asset paid out per period, fee included. */
  maxSpend: bigint;
  /** Largest outflow of one spend without the owner's co-sign. */
  cosignAbove: bigint;
  /**
   * Highest protocol fee floor a token vault accepts, in its token's units;
   * absent means 0, so any listed floor stops refills. An ADA vault's floor
   * ceiling is the rule's 1 ADA.
   */
  maxTokenFloor?: bigint;
  /** Addresses the vault may pay besides the float and the treasury. */
  sellers: string[];
  /** The treasury address when the vault was created (allow-listed). */
  treasury: string;
  /** Network-fee cap for a vault spend, in lovelace. */
  maxTxFee: bigint;
  /**
   * Where this vault's scripts sit as reference scripts, by script hash. With
   * them a spend carries no script bytes: it is cheaper, and two vault spends
   * fit in one transaction.
   */
  refs?: Record<string, ScriptRef>;
  /**
   * The agent key and float of each rule instance the vault used before a
   * limits change, by the rule's script hash, so its history names who
   * signed each earlier spend by the terms then in force.
   */
  earlier?: { rule: string; agent: string; float: string }[];
};

export type ScriptRef = { txHash: string; outputIndex: number };

/** The two Settings instances a vault reads. */
export type VaultContext = {
  /** The owner's fleet Settings, holding the wallet's `WalletConfig`. */
  fleet: SettingsDeployment;
  /** The protocol Settings, holding the `FeeConfig`. */
  protocol: SettingsDeployment;
};

// ------------------------------------------------------------ encodings

function settingsParams(d: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: d.authKeyHash } as const;
  return {
    seedUtxo: d.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: d.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/** The untyped library Settings script of a deployment. */
export function settingsScriptOf(d: SettingsDeployment): PlutusScript {
  return settingsScript(settingsParams(d));
}

export function settingsPolicyOf(d: SettingsDeployment): string {
  const s = settingsScriptOf(d);
  return resolveScriptHash(s.code, s.version);
}

export function settingsAddressOf(d: SettingsDeployment, networkId: number): string {
  return settingsScriptAddress(settingsScriptOf(d), networkId);
}

/** `FeeConfig { treasury, rate_bps, floor, token_floors }`. */
export function feeConfigToData(fee: FeeConfig): Data {
  return mConStr0([
    addressToData(fee.treasury),
    fee.rateBps,
    fee.floor,
    fee.tokenFloors.map((t) => mConStr0([t.unit.slice(0, 56), t.unit.slice(56), t.floor])),
  ]);
}

/** `BudgetState { period, acc_spend }`. */
export function budgetStateToData(s: BudgetState): Data {
  return mConStr0([s.period, s.accSpend]);
}

export type BudgetState = { period: number; accSpend: bigint };

/** The wallet script of a vault. */
export function walletScriptOf(v: VaultDeployment, ctx: VaultContext): PlutusScript {
  return smartWalletScript({
    seedUtxo: v.seedUtxo,
    settingsPolicy: settingsPolicyOf(ctx.fleet),
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: VAULT_TOKEN_NAME,
    admin: { kind: "key", hash: v.owner },
  });
}

export function walletHashOf(v: VaultDeployment, ctx: VaultContext): string {
  const s = walletScriptOf(v, ctx);
  return resolveScriptHash(s.code, s.version);
}

export function vaultAddressOf(
  v: VaultDeployment,
  ctx: VaultContext,
  networkId: number,
): string {
  return smartWalletScriptAddress(walletScriptOf(v, ctx), networkId);
}

/**
 * The `AgentRule` fields, in the order of the on-chain record. A unit test
 * holds this list to the blueprint's AgentRule schema.
 */
export const AGENT_RULE_FIELDS = [
  "wallet",
  "wallet_token_name",
  "agent",
  "expires_at",
  "owner",
  "cosign_above",
  "budget_policy",
  "budget_name",
  "interval",
  "max_spend",
  "max_token_floor",
  "fee_settings_policy",
  "fee_settings_token",
] as const;

/** The `AgentRule` parameter as Plutus data. */
export function agentRuleToData(v: VaultDeployment, ctx: VaultContext): Data {
  const fields: Record<(typeof AGENT_RULE_FIELDS)[number], Data> = {
    wallet: credentialToData({ kind: "script", hash: walletHashOf(v, ctx) }),
    wallet_token_name: VAULT_TOKEN_NAME,
    agent: v.agent,
    expires_at: v.expiresAt,
    owner: v.owner,
    cosign_above: v.cosignAbove,
    budget_policy: v.budget.policyId,
    budget_name: v.budget.assetName,
    interval: v.interval,
    max_spend: v.maxSpend,
    max_token_floor: v.maxTokenFloor ?? 0n,
    fee_settings_policy: settingsPolicyOf(ctx.protocol),
    fee_settings_token: SETTINGS_TOKEN_NAME,
  };
  return mConStr0(AGENT_RULE_FIELDS.map((f) => fields[f]));
}

/** Compiled code of the unparameterised agent rule, from the blueprint. */
export function agentRuleCode(): string {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled: build the on-chain component first (just build).");
  }
  return findValidator(bundledBlueprint, "agent_rule.withdraw");
}

export function agentRuleScriptOf(v: VaultDeployment, ctx: VaultContext): PlutusScript {
  return {
    code: applyRuleParam(agentRuleCode(), agentRuleToData(v, ctx)),
    version: "V3",
  };
}

function applyRuleParam(code: string, param: Data): string {
  return applyParamsToScript(code, [param], "Mesh");
}

/** Addresses the vault may pay: float, treasury, then approved sellers. */
export function allowedRecipients(v: VaultDeployment): string[] {
  return [v.float, v.treasury, ...v.sellers.filter((s) => s !== v.float && s !== v.treasury)];
}

/** The three spender scripts every vault spend runs, in datum order. */
export function spenderScriptsOf(v: VaultDeployment, ctx: VaultContext) {
  const wallet = { kind: "script", hash: walletHashOf(v, ctx) } as const;
  return {
    rule: agentRuleScriptOf(v, ctx),
    allowList: fullRecipientAllowListScript({
      wallet,
      walletTokenName: VAULT_TOKEN_NAME,
      allowed: allowedRecipients(v),
    }),
    feeCap: feeCapScript({
      wallet,
      walletTokenName: VAULT_TOKEN_NAME,
      maxFee: Number(v.maxTxFee),
    }),
  };
}

function hashOf(s: PlutusScript): string {
  return resolveScriptHash(s.code, s.version);
}

/** The vault datum with the rule at `state`; the library scripts keep `0`. */
export function vaultDatum(v: VaultDeployment, ctx: VaultContext, state: BudgetState): WalletDatum {
  const s = spenderScriptsOf(v, ctx);
  return {
    spenders: [
      { scriptHash: hashOf(s.rule), data: budgetStateToData(state) },
      { scriptHash: hashOf(s.allowList), data: 0 },
      { scriptHash: hashOf(s.feeCap), data: 0 },
    ],
    depositors: [],
  };
}

// ------------------------------------------------------------ decoding

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
  map?: { k: PlutusJson; v: PlutusJson }[];
};

function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

/** The rule's state from a vault UTxO's inline datum. */
export function decodeBudgetState(datumCbor: string, ruleHash: string): BudgetState {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const spenders = json.fields?.[0]?.map ?? [];
  const entry = spenders.find((p) => p.k.bytes === ruleHash);
  const fields = entry?.v.fields;
  if (!entry || constrIndex(entry.v) !== 0 || fields?.length !== 2) {
    throw new Error("Vault datum does not hold this vault's agent rule state");
  }
  return { period: Number(fields[0]!.int), accSpend: BigInt(fields[1]!.int!) };
}

/** Rebuild a bech32 address from Plutus `Address` JSON. */
function decodeAddress(json: PlutusJson, networkId: number): string {
  const [payment, stake] = json.fields ?? [];
  const paymentIsScript = constrIndex(payment) === 1;
  const paymentHash = payment?.fields?.[0]?.bytes ?? "";
  const inline = constrIndex(stake) === 0 ? stake?.fields?.[0]?.fields?.[0] : undefined;
  const stakeHash = inline?.fields?.[0]?.bytes;
  const stakeIsScript = constrIndex(inline) === 1;
  return serializeFromParts(paymentHash, paymentIsScript, stakeHash, stakeIsScript, networkId);
}

function serializeFromParts(
  paymentHash: string,
  paymentIsScript: boolean,
  stakeHash: string | undefined,
  stakeIsScript: boolean,
  networkId: number,
): string {
  const obj = paymentIsScript
    ? scriptAddress(paymentHash, stakeHash ?? "", stakeIsScript)
    : pubKeyAddress(paymentHash, stakeHash ?? "", stakeIsScript);
  return serializeAddressObj(obj, networkId);
}

/** Decode a `FeeConfig` from a Settings datum's `current` (or `next`) JSON. */
function decodeFeeConfig(json: PlutusJson | undefined, networkId: number): FeeConfig {
  const [treasury, rate, floor, tokenFloors] = json?.fields ?? [];
  if (constrIndex(json) !== 0 || !treasury || rate?.int === undefined || floor?.int === undefined || !tokenFloors?.list) {
    throw new Error("Protocol Settings value is not a FeeConfig");
  }
  return {
    treasury: decodeAddress(treasury, networkId),
    rateBps: Number(rate.int),
    floor: BigInt(floor.int),
    tokenFloors: tokenFloors.list.map((t) => {
      const [policy, name, f] = t.fields ?? [];
      return { unit: `${policy?.bytes ?? ""}${name?.bytes ?? ""}`, floor: BigInt(f?.int ?? 0) };
    }),
  };
}

/** Decode a `WalletConfig` JSON. */
function decodeWalletConfig(json: PlutusJson | undefined): { members: string[]; threshold: number } {
  const [members, threshold] = json?.fields ?? [];
  return {
    members: (members?.list ?? []).map((m) => m.bytes ?? ""),
    threshold: Number(threshold?.int ?? 0),
  };
}

function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** A Settings UTxO's datum: current and pending values as JSON plus the raw datum. */
export function decodeSettingsDatum(datumCbor: string): {
  current: PlutusJson;
  next: PlutusJson | null;
  nextApply: number | null;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const n = decodeOption(next);
  const a = decodeOption(nextApply);
  return { current: current!, next: n, nextApply: a?.int !== undefined ? Number(a.int) : null };
}

// ------------------------------------------------------------ fee arithmetic

/** Rate part of the fee, rounded up, as the rule computes it. */
export function rateFee(base: bigint, rateBps: number): bigint {
  if (base <= 0n) return 0n;
  return (base * BigInt(rateBps) + 9_999n) / 10_000n;
}

/**
 * What one refill of `payout` owes the treasury, in the budget asset: the
 * larger of the floor and the rate (the lovelace floor for an ADA vault, the
 * token's listed floor for a token vault). The fee output also needs the
 * ledger's minimum ADA; see `Vault.quote`.
 */
export function feeOwed(payout: bigint, fee: FeeConfig, budget: BudgetAsset): bigint {
  const rate = rateFee(payout, fee.rateBps);
  const floor = budget.policyId === ""
    ? fee.floor
    : (fee.tokenFloors.find((t) => t.unit === unitOf(budget))?.floor ?? 0n);
  return rate > floor ? rate : floor;
}

export function periodEnd(time: number, interval: number): number {
  return (Math.floor(time / interval) + 1) * interval;
}

/** Budget left in the period containing `now`. */
export function budgetLeft(v: VaultDeployment, state: BudgetState, now: number): bigint {
  const period = periodEnd(now, v.interval);
  const spent = state.period === period ? state.accSpend : 0n;
  const left = v.maxSpend - spent;
  return left > 0n ? left : 0n;
}

/**
 * The most of the budget asset a hijacked agent key can take from now on:
 * `float` (the float's holdings of the budget asset) plus the budget of every
 * period the key can still spend in, the current one's remainder included.
 */
export function lossLimit(v: VaultDeployment, state: BudgetState, now: number, float: bigint): bigint {
  if (now >= v.expiresAt) return float;
  const thisPeriod = budgetLeft(v, state, now);
  const firstEnd = periodEnd(now, v.interval);
  const laterPeriods = firstEnd >= v.expiresAt
    ? 0
    : Math.ceil((v.expiresAt - firstEnd) / v.interval);
  return float + thisPeriod + BigInt(laterPeriods) * v.maxSpend;
}

function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function mergeAssets(a: Asset[], b: Asset[]): Asset[] {
  const out = a.map((x) => ({ ...x }));
  for (const x of b) {
    const y = out.find((o) => o.unit === x.unit);
    if (y) y.quantity = (BigInt(y.quantity) + BigInt(x.quantity)).toString();
    else out.push({ ...x });
  }
  return out;
}

export function unitOf(b: BudgetAsset): string {
  return b.policyId === "" ? "lovelace" : b.policyId + b.assetName;
}

function quantityOf(amount: Asset[], unit: string): bigint {
  return amount.filter((a) => a.unit === unit).reduce((s, a) => s + BigInt(a.quantity), 0n);
}

function subtract(amount: Asset[], minus: Asset[]): Asset[] {
  const result = amount.map((a) => ({ ...a }));
  for (const m of minus) {
    const r = result.find((a) => a.unit === m.unit);
    if (!r) throw new Error(`Vault holds no ${m.unit}`);
    r.quantity = (BigInt(r.quantity) - BigInt(m.quantity)).toString();
    if (BigInt(r.quantity) < 0n) throw new Error(`Vault holds too little ${m.unit}`);
  }
  return result.filter((a) => BigInt(a.quantity) !== 0n || a.unit === "lovelace");
}

// ------------------------------------------------------------ chain reads

/** The chain's "now": the latest block's time (POSIX ms). */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  try {
    const block = await fetcher.get("blocks/latest"); // Blockfrost and Yaci
    if (block?.time !== undefined) return Number(block.time) * 1000;
  } catch {
    // Koios has no such path; read its tip below.
  }
  const tip = await fetcher.get("tip");
  const row = Array.isArray(tip) ? tip[0] : tip;
  return Number(row.block_time) * 1000;
}

export async function findNftUtxo(
  fetcher: IFetcher,
  address: string,
  unit: string,
): Promise<UTxO | undefined> {
  const utxos = await readAddressUTxOs(fetcher, address);
  const found = utxos.find((u) => u.output.amount.some((a) => a.unit === unit && a.quantity === "1"));
  // Every NFT output here holds an inline datum, so its hash adds nothing,
  // and the Yaci indexer can report one that is not the hash of the datum
  // bytes it returns, which Mesh then refuses to spend.
  if (found?.output.plutusData !== undefined) return { ...found, output: { ...found.output, dataHash: undefined } };
  return found;
}

function keyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key`);
  return pubKeyHash;
}

/** Reward address of a withdraw-0 script, for reading its registration. */
export function scriptRewardAddress(s: PlutusScript, networkId: 0 | 1): string {
  return serializeRewardAddress(hashOf(s), true, networkId);
}

// ------------------------------------------------------------ Settings

export type ChainInput = {
  /** Reads chain state and submits; give the wallet the same provider object. */
  provider: IFetcher & ConstructorParameters<typeof TxBuilder>[0]["provider"];
  network: NetworkInput;
  /** Replaces the builder's script evaluator (tests use it to send attacks to the node). */
  evaluator?: IEvaluator;
  /**
   * How long a Settings proposal stays valid (see proposalWindow: after it is
   * built on preprod, after the latest block elsewhere). It must outlast the
   * longest wait for a block plus submission; a freeze applies only after it.
   */
  proposeTtlMs?: number;
  /**
   * How long an agent spend stays valid (default SPEND_TTL_MS). A young chain,
   * such as a fresh devnet, refuses validity past its time horizon.
   */
  spendTtlMs?: number;
};

function newBuilder(input: ChainInput): TxBuilder {
  return new TxBuilder({
    network: input.network,
    provider: input.provider,
    ...(input.evaluator ? { evaluator: input.evaluator } : {}),
  });
}

/** Options of one agent spend; the overrides exist to build attacks in tests. */
/** The protocol fee Settings output and its datum, as read at one moment. */
export type FeeSnapshot = Awaited<ReturnType<SettingsInstance["fetch"]>>;

/** What one agent spend of `amount` sends to the treasury and takes from the vault. */
export type SpendQuote = {
  /** The tagged treasury output's value: the fee, at least the ledger minimum. */
  feeOut: Asset[];
  /** Budget units of the fee that come out of the vault and count against the budget. */
  feeFromVault: bigint;
  /** Budget units leaving the vault: the amount plus `feeFromVault`. */
  outflow: bigint;
  /** Lovelace the agent's float adds to the fee output (token vaults; 0 for ADA vaults). */
  floatLovelace: bigint;
  /** Whether the owner must co-sign (the outflow is above `cosignAbove`). */
  needsCosign: boolean;
};

export type SpendOptions = {
  /** Recipient; the agent's float by default. Must be allow-listed. */
  to?: string;
  /** POSIX ms the spend is valid from (default: the chain's now). */
  now?: number;
  validUntil?: number;
  signers?: string[];
  feeOverride?: { address?: string; tag?: string; lovelace?: bigint; token?: bigint };
  /**
   * The protocol Settings as read once by the caller, so the quote, the build
   * and any check before it use the same fee config.
   */
  fees?: FeeSnapshot;
  /** Other assets to take from the vault into the payout (only an attack does this). */
  payoutExtra?: Asset[];
  nextOverride?: BudgetState;
};

function networkIdOf(network: NetworkInput): 0 | 1 {
  return networkConfig(network).networkId === 1 ? 1 : 0;
}

/**
 * Raise the lovelace of the output labelled `label` to its ledger minimum,
 * from the protocol parameters, when it holds less. The library's Settings
 * parts carry a fixed 1.5 ADA at launch and the input's value after, but a
 * fee config with a treasury address, a pending proposal or a growing member
 * or token-floor list needs more; the Settings validator lets the value grow.
 */
async function withMinimumAda(input: ChainInput, parts: PartEntry[], label: string): Promise<PartEntry[]> {
  // NaN asks every Mesh provider for the current epoch.
  const params = await input.provider.fetchProtocolParameters(Number.NaN);
  const walk = (p: unknown): unknown => {
    if (Array.isArray(p)) return p.map(walk);
    const o = p as { kind?: string; label?: string; output?: { amount?: { coin?: string } } } | null;
    if (o && typeof o === "object" && o.kind === "output" && o.label === label && o.output?.amount) {
      const need = minCoin(o as never, { coinsPerUtxoSize: params.coinsPerUtxoSize });
      const have = BigInt(o.output.amount.coin ?? "0");
      if (have >= need) return p;
      return { ...o, output: { ...o.output, amount: { ...o.output.amount, coin: need.toString() } } };
    }
    return p;
  };
  return walk(parts) as PartEntry[];
}

/**
 * Launch a Settings instance owned by `wallet`'s key, holding `current`. The
 * protocol launches one for its `FeeConfig`; each owner launches one for its
 * fleet's `WalletConfig`.
 */
export async function launchSettingsInstance(
  input: ChainInput & { wallet: TxWallet; current: Data; applyDelay: number },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  // The Settings validator trusts its delay parameter, so a negative one
  // would let a change apply before it was announced. Zero is allowed: the
  // fleet uses it so a freeze applies as soon as its proposal window closes.
  if (!Number.isSafeInteger(input.applyDelay) || input.applyDelay < 0) {
    throw new Error(`The change delay must be a whole number of milliseconds, 0 or more; got ${input.applyDelay}`);
  }
  const builder = newBuilder(input);
  const { utxos: raw, changeAddress } = await builder.readPayer(input.wallet);
  const utxos = raw.map(toMeshUtxo);
  const seed = utxos.find((u) => u.output.amount.length === 1) ?? utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    authKeyHash: keyHashOf(changeAddress),
    applyDelay: input.applyDelay,
  };
  const parts = launchParts({
    script: settingsScriptOf(deployment),
    seedUtxo: seed,
    datum: { current: input.current, next: null, nextApply: null },
    applyAuth: { kind: "key", hash: deployment.authKeyHash },
    networkId: networkIdOf(input.network),
  });
  const built = await builder.build(await withMinimumAda(input, parts, "settings"), { payer: input.wallet });
  return { built, deployment };
}

/** One launched Settings instance: read it, propose a value, apply it. */
/** One read of a Settings output: the UTxO and its decoded datum. */
export type SettingsSnapshot = { utxo: UTxO; datum: ReturnType<typeof decodeSettingsDatum> };

export class SettingsInstance {
  constructor(
    readonly input: ChainInput & { wallet?: TxWallet },
    readonly deployment: SettingsDeployment,
  ) {}

  get policyId(): string {
    return settingsPolicyOf(this.deployment);
  }

  get address(): string {
    return settingsAddressOf(this.deployment, networkIdOf(this.input.network));
  }

  async fetch(): Promise<{ utxo: UTxO; datum: ReturnType<typeof decodeSettingsDatum> }> {
    const utxo = await findNftUtxo(this.input.provider, this.address, this.policyId + SETTINGS_TOKEN_NAME);
    if (!utxo?.output.plutusData) throw new Error(`Settings UTxO not found at ${this.address}`);
    return { utxo, datum: decodeSettingsDatum(utxo.output.plutusData) };
  }

  private rawDatum(d: ReturnType<typeof decodeSettingsDatum>, current: Data, next: Data | null): SettingsDatum {
    return { current, next, nextApply: d.nextApply };
  }

  /**
   * Propose `value`, keeping the current value until applied. `current` must be
   * the current value as data (the library rewrites the datum from it). `now`,
   * when given, is taken as both the latest block's time and the clock.
   */
  async propose(
    value: Data,
    current: Data,
    now?: number,
    snapshot?: SettingsSnapshot,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    if (!this.input.wallet) throw new Error("A wallet holding the Settings key is needed");
    const blockTime = now ?? (await chainTime(this.input.provider));
    // Build from the output the caller checked, when given: a newer one may
    // hold a proposal the caller did not see and would replace.
    const { utxo, datum } = snapshot ?? (await this.fetch());
    const timing = {
      ...proposalWindow(this.input.network, blockTime, now ?? Date.now(), this.input.proposeTtlMs),
      applyDelay: this.deployment.applyDelay,
    };
    const builder = newBuilder(this.input);
    const built = await builder.build(
      await withMinimumAda(this.input, proposeParts({
        ...timing,
        script: settingsScriptOf(this.deployment),
        settingsUtxo: utxo,
        datum: this.rawDatum(datum, current, null),
        newValue: value,
        proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
      }), "settings"),
      { payer: this.input.wallet },
    );
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /** Make the pending proposal (`next`, as data) current. */
  async apply(next: Data, current: Data, now?: number, snapshot?: SettingsSnapshot): Promise<BuiltTx> {
    if (!this.input.wallet) throw new Error("A wallet holding the Settings key is needed");
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = snapshot ?? (await this.fetch());
    const builder = newBuilder(this.input);
    return builder.build(
      await withMinimumAda(this.input, applyParts({
        script: settingsScriptOf(this.deployment),
        settingsUtxo: utxo,
        datum: { current, next, nextApply: datum.nextApply },
        validFrom,
        applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
      }), "settings"),
      { payer: this.input.wallet },
    );
  }
}

/**
 * Refuse a fee config every vault's rule would refuse: the rate within 0 to
 * 1%, the ADA floor within 0 to 1 ADA, and no negative token floor. (A token
 * floor's ceiling is each vault's own `maxTokenFloor`.)
 */
export function assertFeeConfigValid(fee: FeeConfig): void {
  const problems = [
    ...(Number.isInteger(fee.rateBps) && fee.rateBps >= 0 && fee.rateBps <= MAX_RATE_BPS ? [] : [`rate must be 0 to ${MAX_RATE_BPS} bps`]),
    ...(fee.floor >= 0n && fee.floor <= MAX_FLOOR_LOVELACE ? [] : [`floor must be 0 to ${MAX_FLOOR_LOVELACE} lovelace`]),
    ...fee.tokenFloors.filter((t) => t.floor < 0n).map((t) => `token floor for ${t.unit} is negative`),
  ];
  if (problems.length > 0) throw new Error(`Fee config refused: ${problems.join("; ")}`);
}

/** The protocol's fee Settings instance. */
export class ProtocolFee extends SettingsInstance {
  async read(): Promise<{ current: FeeConfig; pending: { value: FeeConfig; applyAfter: number } | null }> {
    const { datum } = await this.fetch();
    const id = networkIdOf(this.input.network);
    return {
      current: decodeFeeConfig(datum.current, id),
      pending:
        datum.next && datum.nextApply !== null
          ? { value: decodeFeeConfig(datum.next, id), applyAfter: datum.nextApply }
          : null,
    };
  }

  /**
   * Propose a new fee. The rule refuses values above its ceilings, so a
   * proposal above them is a mistake the client stops unless `unchecked`.
   */
  async proposeFee(fee: FeeConfig, opts: { unchecked?: boolean; now?: number } = {}) {
    if (!opts.unchecked) assertFeeConfigValid(fee);
    const { current } = await this.read();
    return this.propose(feeConfigToData(fee), feeConfigToData(current), opts.now);
  }

  async applyFee(now?: number): Promise<BuiltTx> {
    const { current, pending } = await this.read();
    if (!pending) throw new Error("No pending fee change");
    return this.apply(feeConfigToData(pending.value), feeConfigToData(current), now);
  }
}

/** The owner's fleet Settings: the vaults' `WalletConfig`, and the freeze switch. */
export class Fleet extends SettingsInstance {
  async read(snapshot?: SettingsSnapshot): Promise<FleetState> {
    const { datum } = snapshot ?? (await this.fetch());
    const current = decodeWalletConfig(datum.current);
    const next = datum.next ? decodeWalletConfig(datum.next) : null;
    return {
      ...current,
      frozen: isFrozen(current),
      pending: next && datum.nextApply !== null ? { ...next, applyAfter: datum.nextApply } : null,
    };
  }

  /**
   * Propose `config` from one read of the Settings output: the checks a caller
   * makes on `state` hold for the output the proposal spends. Returns the
   * proposed value so the caller can apply exactly that.
   */
  private async proposeConfig(
    snapshot: SettingsSnapshot,
    state: FleetState,
    config: { members: string[]; threshold: number },
    now?: number,
  ) {
    const p = await this.propose(
      walletConfigToData(config),
      walletConfigToData({ members: state.members, threshold: state.threshold }),
      now,
      snapshot,
    );
    return { ...p, value: config };
  }

  /**
   * Propose stopping every agent: a threshold no signer set can reach. It is
   * at least 2, so a fleet with no agents yet (threshold 1, as launched) is
   * told apart from a frozen one.
   */
  async proposeFreeze(now?: number) {
    const snapshot = await this.fetch();
    const state = await this.read(snapshot);
    return this.proposeConfig(snapshot, state, { members: state.members, threshold: Math.max(new Set(state.members).size + 1, 2) }, now);
  }

  async proposeUnfreeze(now?: number) {
    const snapshot = await this.fetch();
    const state = await this.read(snapshot);
    return this.proposeConfig(snapshot, state, { members: state.members, threshold: 1 }, now);
  }

  /**
   * Propose the member list (agent keys) with the fleet running. Refused
   * while the fleet is frozen or a change is pending: setting members runs the
   * fleet, and only `proposeUnfreeze` may end a freeze.
   */
  async proposeMembers(members: string[], now?: number) {
    const snapshot = await this.fetch();
    const state = await this.read(snapshot);
    if (state.frozen) throw new Error("The fleet is frozen: unfreeze it before changing its agents");
    if (state.pending) throw new Error("A fleet change is pending: apply it before changing its agents");
    return this.proposeConfig(snapshot, state, { members, threshold: 1 }, now);
  }

  /**
   * Add one agent key to the members the fleet's current Settings output
   * holds, under the same refusals as `proposeMembers`; the union is taken
   * from the output the proposal spends, so a concurrent enrolment that
   * already landed is kept.
   */
  async proposeAddMember(key: string, now?: number) {
    const snapshot = await this.fetch();
    const state = await this.read(snapshot);
    if (state.frozen) throw new Error("The fleet is frozen: unfreeze it before changing its agents");
    if (state.pending) throw new Error("A fleet change is pending: apply it before changing its agents");
    if (state.members.includes(key)) return null;
    return this.proposeConfig(snapshot, state, { members: [...state.members, key], threshold: 1 }, now);
  }

  /**
   * Apply the pending change. With `expected`, only when the pending value is
   * exactly that one, so a caller applies the proposal it made and not one
   * that replaced it.
   */
  async applyPending(now?: number, expected?: { members: string[]; threshold: number }): Promise<BuiltTx> {
    const snapshot = await this.fetch();
    const state = await this.read(snapshot);
    if (!state.pending) throw new Error("No pending fleet change");
    const pending = { members: state.pending.members, threshold: state.pending.threshold };
    if (expected && JSON.stringify(pending) !== JSON.stringify(expected)) {
      throw new Error("The pending fleet change is not the one proposed here; read the fleet again before applying");
    }
    return this.apply(
      walletConfigToData(pending),
      walletConfigToData({ members: state.members, threshold: state.threshold }),
      now,
      snapshot,
    );
  }
}

export type FleetState = {
  members: string[];
  threshold: number;
  frozen: boolean;
  pending: { members: string[]; threshold: number; applyAfter: number } | null;
};

/**
 * Whether a fleet config is frozen: its threshold is above what its members
 * can reach. A fleet with no agents and threshold 1 (as launched) is not: it
 * is waiting for its first agent.
 */
export function isFrozen(config: { members: string[]; threshold: number }): boolean {
  return config.threshold > Math.max(new Set(config.members).size, 1);
}

/** A fleet `WalletConfig` value with these agents and the fleet running. */
export function fleetConfigData(members: string[]): Data {
  return walletConfigToData({ members, threshold: 1 });
}

// ------------------------------------------------------------ the vault

export type VaultState = {
  utxo: UTxO;
  state: BudgetState;
  /** Budget asset held. */
  balance: bigint;
  lovelace: bigint;
};

/** Plan a vault: pick its seed UTxO from the owner's wallet. */
export async function planVault(
  input: ChainInput & { ownerWallet: TxWallet },
  params: Omit<VaultDeployment, "seedUtxo" | "owner">,
): Promise<VaultDeployment> {
  const builder = newBuilder(input);
  const { utxos: raw, changeAddress } = await builder.readPayer(input.ownerWallet);
  const utxos = raw.map(toMeshUtxo);
  const seed = utxos.find((u) => u.output.amount.length === 1) ?? utxos[0];
  if (!seed) throw new Error("Owner wallet has no UTxO to seed the vault");
  return {
    ...params,
    seedUtxo: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    owner: keyHashOf(changeAddress),
  };
}

export class Vault {
  constructor(
    readonly input: ChainInput,
    readonly deployment: VaultDeployment,
    readonly ctx: VaultContext,
  ) {}

  get networkId(): 0 | 1 {
    return networkIdOf(this.input.network);
  }
  get walletScript(): PlutusScript {
    return walletScriptOf(this.deployment, this.ctx);
  }
  get walletHash(): string {
    return walletHashOf(this.deployment, this.ctx);
  }
  get address(): string {
    return vaultAddressOf(this.deployment, this.ctx, this.networkId);
  }
  get nftUnit(): string {
    return this.walletHash + VAULT_TOKEN_NAME;
  }
  get scripts() {
    return spenderScriptsOf(this.deployment, this.ctx);
  }
  get ruleHash(): string {
    return hashOf(this.scripts.rule);
  }
  get protocol(): ProtocolFee {
    return new ProtocolFee(this.input, this.ctx.protocol);
  }
  get fleet(): Fleet {
    return new Fleet(this.input, this.ctx.fleet);
  }
  private builder(): TxBuilder {
    return newBuilder(this.input);
  }

  /**
   * Create the vault: mint its NFT from the seed, register the three spender
   * scripts (their stake deposits come back on close) and lock `deposit` in it.
   * Signed by the owner.
   */
  async create(ownerWallet: TxWallet, deposit: Asset[], fundFloat = 0n): Promise<BuiltTx> {
    const builder = this.builder();
    const { utxos: raw } = await builder.readPayer(ownerWallet);
    const seed = raw.map(toMeshUtxo).find(
      (u) => u.input.txHash === this.deployment.seedUtxo.txHash && u.input.outputIndex === this.deployment.seedUtxo.outputIndex,
    );
    if (!seed) throw new Error("The vault's seed UTxO is not in the owner's wallet");
    const s = this.scripts;
    const datum = vaultDatum(this.deployment, this.ctx, { period: 0, accSpend: 0n });
    const parts = walletMintParts({
      script: this.walletScript,
      walletTokenName: VAULT_TOKEN_NAME,
      seedUtxo: seed,
      datum,
      admin: { kind: "key", hash: this.deployment.owner },
      registerScripts: [s.rule, s.allowList, s.feeCap],
      networkId: this.networkId,
    });
    // The library locks the minimum ADA; fund the vault in the same output.
    const funded = withVaultValue(
      parts,
      this.address,
      [{ unit: this.nftUnit, quantity: "1" }, ...deposit],
      walletDatumToData(datum),
    );
    // The float pays the network fee of the agent's first refill.
    const float = fundFloat > 0n
      ? [output({ address: this.deployment.float, value: [{ unit: "lovelace", quantity: fundFloat.toString() }] })]
      : [];
    return builder.build([...funded, ...float], { payer: ownerWallet });
  }

  async read(): Promise<VaultState | null> {
    const utxo = await findNftUtxo(this.input.provider, this.address, this.nftUnit);
    if (!utxo?.output.plutusData) return null;
    return {
      utxo,
      state: decodeBudgetState(utxo.output.plutusData, this.ruleHash),
      balance: quantityOf(utxo.output.amount, unitOf(this.deployment.budget)),
      lovelace: quantityOf(utxo.output.amount, "lovelace"),
    };
  }

  /**
   * The address that holds this vault's reference scripts: the owner's
   * payment key with no stake part. Wallets list only their own (staked)
   * address, so they never pick these outputs to pay with, and the owner key
   * can still spend them to take the ADA back.
   */
  get referenceAddress(): string {
    return serializeAddressObj(pubKeyAddress(this.deployment.owner), this.networkId);
  }

  /**
   * Put the vault's four scripts on chain as reference scripts at
   * `referenceAddress`. Returns the built transaction and the refs to store in
   * the deployment.
   */
  async publishReferenceScripts(ownerWallet: TxWallet): Promise<{ built: BuiltTx; refs: Record<string, ScriptRef> }> {
    const ownerAddress = this.referenceAddress;
    const s = this.scripts;
    const scripts = [this.walletScript, s.rule, s.allowList, s.feeCap];
    const parts = scripts.map((script, i) =>
      output({ label: `ref${i}`, address: ownerAddress, value: [], scriptRef: script }),
    );
    const built = await this.builder().build(parts, { payer: ownerWallet });
    const refs: Record<string, ScriptRef> = {};
    scripts.forEach((script, i) => {
      const out = built.outputs.find((o) => (o as { label?: string }).label === `ref${i}`);
      if (!out) throw new Error("Reference script output missing from the built transaction");
      refs[hashOf(script)] = { txHash: built.txHash, outputIndex: out.outputIndex };
    });
    return { built, refs };
  }

  /** Anyone may add funds (the vault has no depositor scripts). */
  async deposit(payer: TxWallet, amount: Asset[]): Promise<BuiltTx> {
    const v = await this.mustRead();
    const datum = vaultDatum(this.deployment, this.ctx, v.state);
    return this.builder().build(
      walletDepositParts({ script: this.walletScript, walletUtxo: v.utxo, datum, deposit: amount }),
      { payer },
    );
  }

  private async mustRead(): Promise<VaultState> {
    const v = await this.read();
    if (!v) throw new Error(`Vault ${this.deployment.name} not found at ${this.address}`);
    return v;
  }

  /**
   * An agent spend: pay `amount` of the budget asset to `to` (the float by
   * default), plus the protocol fee to the treasury in an output tagged with
   * this vault. The agent's wallet pays the network fee and signs; above
   * `cosignAbove` the owner must sign too (see `built.missing`).
   */
  async spend(agentWallet: TxWallet, amount: bigint, opts: SpendOptions = {}): Promise<BuiltTx> {
    return (await this.prepareSpend(agentWallet, amount, opts)).built;
  }

  /** `spend`, with the quote and validity the transaction was built from. */
  async prepareSpend(
    agentWallet: TxWallet,
    amount: bigint,
    opts: SpendOptions = {},
  ): Promise<{ built: BuiltTx; quote: SpendQuote; validUntil: number }> {
    const plan = await this.spendPlan(amount, opts);
    const built = await this.builder().build(plan.parts, { payer: agentWallet });
    return { built, quote: plan.quote, validUntil: plan.validUntil };
  }

  /**
   * Price an agent spend of `amount`: the protocol fee, the fee output's ledger
   * minimum (computed for the real output: treasury address, tag and assets),
   * and what leaves the vault. One quote feeds the build, the co-sign decision
   * and the CLI and console, so they agree.
   */
  async quote(amount: bigint, override: SpendOptions["feeOverride"] = {}, fees?: FeeSnapshot): Promise<SpendQuote> {
    const fee = decodeFeeConfig((fees ?? (await this.protocol.fetch())).datum.current, this.networkId);
    // NaN asks every Mesh provider for the current epoch.
    const params = await this.input.provider.fetchProtocolParameters(Number.NaN);
    const budget = this.deployment.budget;
    const unit = unitOf(budget);
    const owed = feeOwed(amount, fee, budget);
    const ada = budget.policyId === "";
    const feeToken = ada ? 0n : (override.token ?? owed);
    const tokenPart: Asset[] = !ada && feeToken > 0n ? [{ unit, quantity: feeToken.toString() }] : [];
    const minAda = (lovelace: bigint) =>
      minCoin(
        output({
          address: override.address ?? fee.treasury,
          // Mesh refuses a zero quantity; with none, the output holds only the tokens.
          value: [...(lovelace > 0n ? [{ unit: "lovelace", quantity: lovelace.toString() }] : []), ...tokenPart],
          datum: { type: "inline", data: override.tag ?? this.walletHash },
        }),
        { coinsPerUtxoSize: params.coinsPerUtxoSize },
      );
    // ADA vault: the fee is lovelace, at least the output's minimum. Token
    // vault: the fee is in the token, and the output's minimum ADA comes from
    // the agent's float and is not part of the fee.
    let feeLovelace = override.lovelace ?? (ada ? owed : 0n);
    if (override.lovelace === undefined) {
      // The minimum depends on the lovelace field's own size; one more pass settles it.
      feeLovelace = maxBig(feeLovelace, minAda(feeLovelace));
      feeLovelace = maxBig(feeLovelace, minAda(feeLovelace));
    }
    const feeOut: Asset[] = [{ unit: "lovelace", quantity: feeLovelace.toString() }, ...tokenPart];
    const feeFromVault = ada ? feeLovelace : feeToken;
    const outflow = amount + feeFromVault;
    return {
      feeOut,
      feeFromVault,
      outflow,
      floatLovelace: ada ? 0n : feeLovelace,
      needsCosign: outflow > this.deployment.cosignAbove,
    };
  }

  /** The parts of one agent spend, to build alone or with another vault's. */
  async spendParts(amount: bigint, opts: SpendOptions = {}): Promise<PartEntry[]> {
    return (await this.spendPlan(amount, opts)).parts;
  }

  /** The parts of one agent spend with its quote and the end of its validity. */
  async spendPlan(
    amount: bigint,
    opts: SpendOptions = {},
  ): Promise<{ parts: PartEntry[]; quote: SpendQuote; validUntil: number }> {
    const v = await this.mustRead();
    const now = opts.now ?? (await chainTime(this.input.provider));
    const fees = opts.fees ?? (await this.protocol.fetch());
    const fee = decodeFeeConfig(fees.datum.current, this.networkId);
    const unit = unitOf(this.deployment.budget);
    const override = opts.feeOverride ?? {};
    const quote = await this.quote(amount, override, fees);

    const payout: Asset[] = mergeAssets([{ unit, quantity: amount.toString() }], opts.payoutExtra ?? []);
    const fromVault: Asset[] = this.deployment.budget.policyId === ""
      ? quote.feeOut
      : quote.feeOut.filter((a) => a.unit !== "lovelace");
    const leaving = mergeAssets(payout, fromVault);
    const period = periodEnd(now, this.deployment.interval);
    const spentBefore = v.state.period === period ? v.state.accSpend : 0n;
    const next = opts.nextOverride ?? { period, accSpend: spentBefore + quote.outflow };
    const signers = opts.signers ?? [this.deployment.agent, ...(quote.needsCosign ? [this.deployment.owner] : [])];

    const s = this.scripts;
    const validUntil = opts.validUntil ??
      Math.min(now + (this.input.spendTtlMs ?? SPEND_TTL_MS), period, this.deployment.expiresAt);
    const parts: PartEntry[] = [
      ...walletSpendParts({
        script: this.walletScript,
        walletUtxo: v.utxo,
        settingsUtxo: (await this.fleet.fetch()).utxo,
        datum: vaultDatum(this.deployment, this.ctx, next),
        payoutAddress: opts.to ?? this.deployment.float,
        payoutAmount: payout,
        changeAmount: subtract(v.utxo.output.amount, leaving),
        signers,
        spenderScripts: [s.rule, s.allowList, s.feeCap],
        validFrom: now,
        validUntil,
      }),
      referenceInput({ utxo: fees.utxo }),
      output({
        address: override.address ?? fee.treasury,
        value: quote.feeOut,
        datum: { type: "inline", data: override.tag ?? this.walletHash },
      }),
    ];
    return {
      parts: this.deployment.refs ? withReferenceScripts(parts, this.deployment.refs) : parts,
      quote,
      validUntil,
    };
  }

  /**
   * Change the vault's limits: swap its rule instance (and the allow-list or
   * fee cap when sellers or the network fee cap change) with the wallet's
   * `UpdatePermissions`, which only the owner's key can authorize. `next` is
   * the same vault with new parameters; its wallet (seed and owner) must be
   * unchanged, so the address, NFT and funds stay where they are. A new rule
   * instance starts with an empty period (its `publish` accepts only that),
   * so the spend already counted this period is not carried over; when the
   * rule's own parameters are unchanged (a seller or fee cap change only),
   * the rule instance stays and keeps its count. Returns the
   * transaction and the vault record to save once it is confirmed.
   *
   * The wallet script must be on chain as a reference script (as
   * `publishReferenceScripts` and the CLI's vault-create leave it): attached,
   * it and both rule instances make the transaction larger than the ledger
   * allows.
   */
  async changeLimits(ownerWallet: TxWallet, next: VaultDeployment): Promise<{ built: BuiltTx; deployment: VaultDeployment }> {
    if (walletHashOf(next, this.ctx) !== this.walletHash || next.name !== this.deployment.name) {
      throw new Error("Changing limits keeps the vault's name, seed and owner; create a new vault to change those");
    }
    if (unitOf(next.budget) !== unitOf(this.deployment.budget)) {
      throw new Error("Changing limits keeps the vault's budget asset; create a new vault to budget another asset");
    }
    const refs = this.deployment.refs;
    if (!refs?.[this.walletHash]) {
      throw new Error("Publish the vault's reference scripts first: the change is too large with the wallet script attached");
    }
    const v = await this.mustRead();
    const s = this.scripts;
    const ns = spenderScriptsOf(next, this.ctx);
    const oldHashes = new Set([s.rule, s.allowList, s.feeCap].map(hashOf));
    const newHashes = new Set([ns.rule, ns.allowList, ns.feeCap].map(hashOf));
    const parts = walletUpdatePermissionsParts({
      script: this.walletScript,
      walletUtxo: v.utxo,
      // A rule instance that stays keeps its count; only a new one starts
      // empty, as its publish requires.
      newDatum: vaultDatum(next, this.ctx, hashOf(ns.rule) === this.ruleHash ? v.state : { period: 0, accSpend: 0n }),
      admin: { kind: "key", hash: this.deployment.owner },
      registerScripts: [ns.rule, ns.allowList, ns.feeCap].filter((x) => !oldHashes.has(hashOf(x))),
      deregisterScripts: [s.rule, s.allowList, s.feeCap].filter((x) => !newHashes.has(hashOf(x))),
    });
    // Every known reference output serves this transaction, the removed
    // scripts' included (their unregistration runs them); the saved record
    // keeps only those of scripts still in use.
    const built = await this.builder().build(withReferenceScripts(parts, refs), { payer: ownerWallet });
    const kept = Object.fromEntries(Object.entries(refs).filter(([h]) => newHashes.has(h) || h === this.walletHash));
    const d = this.deployment;
    const earlier = hashOf(ns.rule) === this.ruleHash ? d.earlier : [...(d.earlier ?? []), { rule: this.ruleHash, agent: d.agent, float: d.float }];
    return { built, deployment: { ...next, refs: kept, ...(earlier ? { earlier } : {}) } };
  }

  /** Close the vault: burn its NFT, unregister its scripts, owner takes all. */
  async close(ownerWallet: TxWallet): Promise<BuiltTx> {
    const v = await this.mustRead();
    const s = this.scripts;
    return this.builder().build(
      walletCloseParts({
        script: this.walletScript,
        walletTokenName: VAULT_TOKEN_NAME,
        walletUtxo: v.utxo,
        admin: { kind: "key", hash: this.deployment.owner },
        deregisterScripts: [s.rule, s.allowList, s.feeCap],
      }),
      { payer: ownerWallet },
    );
  }
}

/**
 * Point every attached script that has a reference output at that output
 * instead. The library's builders take scripts by value; this rewrites the
 * parts they return, so the scripts' hashes and redeemers stay as built.
 */
export function withReferenceScripts(parts: PartEntry[], refs: Record<string, ScriptRef>): PartEntry[] {
  const walk = (p: unknown): unknown => {
    if (Array.isArray(p)) return p.map(walk);
    if (p === null || typeof p !== "object") return p;
    const o = p as Record<string, unknown>;
    if (o.type === "attached" && typeof o.scriptHash === "string" && refs[o.scriptHash]) {
      const r = refs[o.scriptHash]!;
      return {
        type: "reference",
        input: { transaction_id: r.txHash, index: r.outputIndex },
        version: o.version,
        // No size: the builder reads the reference output for it, and the
        // size it checks is the stored form's, which is not the code's length.
        scriptHash: o.scriptHash,
      };
    }
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) copy[k] = walk(v);
    return copy;
  };
  return walk(parts) as PartEntry[];
}

/**
 * Replace the wallet output of the library's mint parts with a funded one. The
 * library mints with the minimum ADA only; a vault is created funded. The
 * label must stay "wallet": the mint redeemer points at that output.
 */
function withVaultValue(parts: PartEntry[], address: string, value: Asset[], datum: Data): PartEntry[] {
  let replaced = 0;
  const walk = (p: unknown): unknown => {
    if (Array.isArray(p)) return p.map(walk);
    const o = p as { kind?: string; output?: { address?: string } } | null;
    if (o && typeof o === "object" && o.kind === "output" && o.output?.address === address) {
      replaced++;
      return output({ label: "wallet", address, value, datum: { type: "inline", data: datum } });
    }
    return p;
  };
  const out = walk(parts) as PartEntry[];
  if (replaced !== 1) throw new Error("Could not find the vault output in the mint parts");
  return out;
}
