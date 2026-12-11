import {
  applyCborEncoding,
  applyParamsToScript,
  type BuiltTx,
  deserializeDatum,
  guard,
  type IFetcher,
  mConStr0,
  mConStr1,
  mint,
  networkConfig,
  output,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  serializeRewardAddress,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";
import { deregisterWithdrawalScript, registerWithdrawalScript, SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs";

import { bundledBlueprint, findValidator } from "./blueprint.js";
import { dustKeyBytes } from "./dust-key.js";
import { MAPPING_ENTRY_LOVELACE, MIDNIGHT_MAPPING_TESTNET_CODE, TEST_CNIGHT_PREPROD_CODE } from "./midnight-mapping.js";
import { type ChainInput, VAULT_TOKEN_NAME, type Vault } from "./vault.js";

// The Midnight DUST link (spec/agent-vault.md, "Midnight DUST link"): the
// owner's NIGHT sits at an address whose payment and stake parts are the
// vault's `dust_link` script, and a mapping entry at Midnight's mapping
// validator names that script, so the NIGHT's DUST goes to the agent's
// Midnight DUST address. Only the owner links, moves, removes or takes the
// NIGHT back. Browser-safe, like vault.ts.
//
// Midnight's node records a DUST recipient for each NIGHT output when the
// output is created, from the registration in force then, and ends that
// output's generation when it is spent. So a change of registration reaches
// existing NIGHT only once each output is spent and created again (rotated);
// the client tells a complete change from a partial one, and removing the
// link alone leaves existing outputs generating for the last recipient until
// they are taken back.

/** Midnight's mapping validator, test-network build: the same script, and hash, on every network it is put on. */
export function midnightMappingScript(): PlutusScript {
  // Wrapped once more, as applyParamsToScript returns code: resolveScriptHash
  // hashes the code as given, and the blueprint's single wrapping would give
  // another hash than the one on chain.
  return { code: applyCborEncoding(MIDNIGHT_MAPPING_TESTNET_CODE), version: "V3" };
}

/**
 * Test cNIGHT on Cardano preprod, the NIGHT this link counts: Midnight's test
 * mint policy named in its preprod chain spec, with an empty asset name.
 * Amounts are in Stars (1,000,000 per NIGHT).
 */
export const PREPROD_NIGHT_UNIT = "d2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1";

/**
 * The most outputs at the NIGHT address one transaction spends by default.
 * Each is a script input, so a transaction spending all of them could outgrow
 * the ledger's size or execution limits; rotating and taking back are
 * repeated instead, with a smaller batch when even this one does not fit.
 */
export const MAX_NIGHT_INPUTS = 10;

/**
 * The networks the link runs on: preprod, whose mapping validator is the
 * test-network build here, and a local devnet carrying that same script for
 * tests. Anything else, mainnet first, is refused.
 */
export type DustNetwork = "preprod" | "devnet";

export function dustNetworkOf(input: ChainInput): DustNetwork {
  const c = networkConfig(input.network);
  if (c.networkId === 0 && (c.name === "preprod" || c.name === "devnet")) return c.name;
  throw new Error(
    `The DUST link runs on Cardano preprod (or a local devnet for tests), not ${c.name ?? "this network"}: Midnight's mapping validator differs elsewhere`,
  );
}

/**
 * Mint test cNIGHT to `payer` from Midnight's always-true test policy, on
 * Cardano preprod only: the policy is public test money, but a NIGHT unit
 * minted on any other network would be a stand-in this client counts as
 * NIGHT nowhere.
 */
export async function mintTestNight(input: ChainInput, payer: TxWallet, stars: bigint): Promise<BuiltTx> {
  if (networkConfig(input.network).name !== "preprod") throw new Error("Test cNIGHT is minted on Cardano preprod only");
  if (stars <= 0n || stars > 1_000_000_000n) throw new Error("Mint between 1 Star and 1,000 NIGHT of test cNIGHT");
  const script: PlutusScript = { code: applyCborEncoding(TEST_CNIGHT_PREPROD_CODE), version: "V3" };
  if (resolveScriptHash(script.code, script.version) !== PREPROD_NIGHT_UNIT) throw new Error("The test cNIGHT policy's code does not hash to its policy id");
  const to = await payer.getChangeAddress();
  return new TxBuilder({ network: input.network, provider: input.provider }).build(
    [
      mint.plutus({ script, redeemer: { data: mConStr0([]) }, assets: { "": stars } }),
      output({ address: to, value: [{ unit: PREPROD_NIGHT_UNIT, quantity: stars.toString() }] }),
    ],
    { payer },
  );
}

/** A mapping entry naming a vault's link. */
export type DustEntry = {
  utxo: UTxO;
  /** The DUST address it names, hex. */
  dustAddress: string;
  /** Whether it holds the mapping validator's auth token, without which Midnight ignores it. */
  authentic: boolean;
};

type PlutusJson = { constructor?: number | bigint; fields?: PlutusJson[]; bytes?: string };

/**
 * The `DustMappingDatum { c_wallet, dust_address }` of an entry, or null when
 * the bytes are not one with a Script credential: Midnight's validator declares
 * `c_wallet` a Credential, Script being its constructor 1.
 */
export function decodeMappingDatum(cbor: string): { script: string; dustAddress: string } | null {
  try {
    const d = deserializeDatum<PlutusJson>(cbor);
    if (Number(d.constructor) !== 0 || d.fields?.length !== 2) return null;
    const [wallet, address] = d.fields;
    if (Number(wallet?.constructor) !== 1 || wallet?.fields?.length !== 1) return null;
    const script = wallet.fields[0]?.bytes;
    if (script === undefined || !/^[0-9a-f]{56}$/.test(script) || address?.bytes === undefined) return null;
    return { script, dustAddress: address.bytes };
  } catch {
    return null;
  }
}

/** Entries naming a Script credential, by its hash, decoded once from one read of the mapping address. */
export type MappingSnapshot = Map<string, DustEntry[]>;

export function mappingSnapshot(utxos: UTxO[], mappingHash: string): MappingSnapshot {
  const byScript: MappingSnapshot = new Map();
  for (const u of utxos) {
    const d = u.output.plutusData ? decodeMappingDatum(u.output.plutusData) : null;
    if (!d) continue;
    const entry: DustEntry = {
      // As for the vault output: an inline datum makes the hash redundant,
      // and Yaci can report one Mesh then refuses to spend.
      utxo: { ...u, output: { ...u.output, dataHash: undefined } },
      dustAddress: d.dustAddress,
      authentic: u.output.amount.some((a) => a.unit === mappingHash && a.quantity === "1"),
    };
    byScript.set(d.script, [...(byScript.get(d.script) ?? []), entry]);
  }
  return byScript;
}

/**
 * An address's outputs, or an error when the provider could not read them.
 * Mesh's Koios, Blockfrost and Yaci providers all answer [] when a request
 * fails, which would read as "no entry" or "no NIGHT" and let a duplicate
 * link through; so an empty answer is confirmed by a request that throws on
 * failure before anything is decided from it.
 */
export async function readAddressUTxOs(provider: IFetcher, address: string): Promise<UTxO[]> {
  const utxos = await provider.fetchAddressUTxOs(address);
  if (utxos.length > 0) return utxos;
  const p = provider as unknown as {
    _axiosInstance?: { defaults?: { baseURL?: string } };
    post(url: string, body: unknown): Promise<unknown>;
    get(url: string): Promise<unknown>;
  };
  // Koios reads addresses by POST; Blockfrost, Demeter and Yaci Store by GET.
  const koios = String(p._axiosInstance?.defaults?.baseURL ?? "").includes("koios");
  let reply: unknown;
  try {
    reply = koios ? await p.post("address_info", { _addresses: [address] }) : await p.get(`addresses/${address}/utxos?page=1`);
  } catch (e) {
    // Blockfrost answers 404 for an address that has never held anything.
    if (!koios && String(e).includes('"status":404')) return [];
    throw new Error(`Could not read ${address} from the chain provider, so nothing is decided from it: ${String(e).slice(0, 200)}`);
  }
  // Only the documented empty shapes count as empty: Koios's [] (an address
  // never seen) or entries whose utxo_set is an empty list, and an empty page
  // elsewhere. Anything else is a reply this client cannot read.
  const empty = koios
    ? Array.isArray(reply) && reply.every((i) => typeof i === "object" && i !== null && Array.isArray((i as { utxo_set?: unknown }).utxo_set) && (i as { utxo_set: unknown[] }).utxo_set.length === 0)
    : Array.isArray(reply) && reply.length === 0;
  if (!empty) throw new Error(`The chain provider's reply for ${address} is not a readable empty answer; nothing is decided from it`);
  return [];
}

/** One read of the mapping address, decoded, for every vault's link on the network. */
export async function readMappingSnapshot(input: ChainInput): Promise<MappingSnapshot> {
  dustNetworkOf(input);
  const m = midnightMappingScript();
  const hash = resolveScriptHash(m.code, m.version);
  const utxos = await readAddressUTxOs(input.provider, serializeAddressObj(scriptAddress(hash), 0));
  return mappingSnapshot(utxos, hash);
}

/** Overrides that build what the client would refuse, for the devnet attack tests. Refused elsewhere. */
export type DustLinkOverrides = {
  /** The key that signs in place of the owner. */
  signer?: string;
  /** Skip the client's own checks (frozen fleet, vault gone, an entry already there). */
  unchecked?: boolean;
  /** Leave out the vault's reference input. */
  withoutVault?: boolean;
  /** How many entries naming the link to create (one carries the auth token). */
  entries?: number;
  /** Leave the NIGHT where it is, so only the link's withdraw-0 judges the transaction. */
  noRotation?: boolean;
};

/** The batch a change, a rotation or a take spends, open on every network. */
export type DustBatch = {
  /** Spend at most this many NIGHT-address outputs (default MAX_NIGHT_INPUTS). */
  maxInputs?: number;
  /** Spend exactly these NIGHT outputs ("txHash#index") and no other; refused if one is missing. */
  only?: string[];
};

const outRef = (u: UTxO) => `${u.input.txHash}#${u.input.outputIndex}`;

export type DustLinkOptions = {
  /** The NIGHT unit (policy id + asset name). Only a local devnet may name a stand-in; preprod counts test cNIGHT. */
  nightUnit?: string;
};

/** A NIGHT output and whether it was created under the current link. */
export type NightOutput = {
  utxo: UTxO;
  /** Stars of NIGHT it holds. */
  stars: bigint;
  /**
   * True when created by the transaction that made the current link or
   * after it, so Midnight records the current DUST address for it. False when
   * created earlier: it still generates for whatever was registered then,
   * until it is rotated or taken back. Null when there is no single link.
   */
  current: boolean | null;
};

/** What a vault's link holds and names now. */
export type DustLinkStatus = {
  nightAddress: string;
  /** Stars of NIGHT held at the NIGHT address. */
  stars: bigint;
  night: NightOutput[];
  /** Outputs there holding no NIGHT: the owner's to take back, never counted. */
  otherOutputs: number;
  /**
   * Outputs locked with only a datum hash, which this client cannot spend:
   * their NIGHT still generates for whatever was registered when they were
   * made, and neither a rotation nor dust-take reaches it.
   */
  hashOnly: { outputs: number; stars: bigint };
  /** Entries with the mapping's auth token. Exactly one is a link; two or more are a conflict Midnight ignores. */
  linked: DustEntry[];
  /** Entries naming the link without the token, which Midnight ignores. */
  stray: DustEntry[];
  /** NIGHT outputs created before the single current link: they still generate for an earlier recipient (or none). */
  pending: number;
};

/** A built change to the link and how far it moved the NIGHT. */
export type DustChange = {
  built: BuiltTx;
  /** NIGHT outputs this transaction recreates under the new state. */
  rotated: number;
  /** NIGHT outputs it leaves as they were: they keep their earlier recipient until rotated. */
  pending: number;
  /** References of the outputs it leaves, for a targeted rotation. */
  left?: string[];
};

/** The position of a transaction on chain, for ordering outputs against the link's own transaction. */
type ChainPosition = { slot: bigint; index: number };

export class DustLink {
  readonly network: DustNetwork;
  readonly mapping: PlutusScript;
  readonly nightUnit: string;

  constructor(
    readonly input: ChainInput,
    readonly vault: Vault,
    options: DustLinkOptions = {},
  ) {
    // One effective network, the one this link builds on; the vault must sit
    // on the same one.
    this.network = dustNetworkOf(input);
    if (networkConfig(vault.input.network).name !== this.network) {
      throw new Error("The vault and the DUST link must be on the same network");
    }
    this.mapping = midnightMappingScript();
    if (options.nightUnit !== undefined && options.nightUnit !== PREPROD_NIGHT_UNIT && this.network !== "devnet") {
      throw new Error("Only a local devnet may count a stand-in for NIGHT; preprod counts test cNIGHT");
    }
    this.nightUnit = options.nightUnit ?? PREPROD_NIGHT_UNIT;
  }

  private overrides(o: DustLinkOverrides): void {
    if (Object.keys(o).length > 0 && this.network !== "devnet") throw new Error("Test overrides run on a local devnet only");
  }

  /** DustLink { owner, vault, vault_token_name, fleet_settings_policy, fleet_settings_token, mapping }. */
  get script(): PlutusScript {
    if (bundledBlueprint === null) {
      throw new Error("No blueprint bundled: build the on-chain component first (just build).");
    }
    const code = findValidator(bundledBlueprint, "dust_link.withdraw");
    const param = mConStr0([
      this.vault.deployment.owner,
      this.vault.walletHash,
      VAULT_TOKEN_NAME,
      this.vault.fleet.policyId,
      SETTINGS_TOKEN_NAME,
      this.mappingHash,
    ]);
    return { code: applyParamsToScript(code, [param], "Mesh"), version: "V3" };
  }

  get hash(): string {
    return resolveScriptHash(this.script.code, "V3");
  }

  get mappingHash(): string {
    return resolveScriptHash(this.mapping.code, this.mapping.version);
  }

  /** Where the NIGHT goes: the link script as both payment and stake part. */
  get nightAddress(): string {
    return serializeAddressObj(scriptAddress(this.hash, this.hash, true), 0);
  }

  /** The link's reward address (stake_test1...): the credential Midnight registers, as its indexer names it. */
  get rewardAddress(): string {
    return serializeRewardAddress(this.hash, true, 0) as string;
  }

  get mappingAddress(): string {
    return serializeAddressObj(scriptAddress(this.mappingHash), 0);
  }

  private builder(): TxBuilder {
    return new TxBuilder({
      network: this.input.network,
      provider: this.input.provider,
      ...(this.input.evaluator ? { evaluator: this.input.evaluator } : {}),
    });
  }

  /** Register the link's stake credential, once per vault, before linking: its withdraw-0 runs only once registered. */
  async register(payer: TxWallet): Promise<BuiltTx> {
    return this.builder().build([registerWithdrawalScript(this.script)], { payer });
  }

  /** Take back the stake deposit once the link is no longer used. Owner only. */
  async unregister(ownerWallet: TxWallet, o: DustLinkOverrides = {}): Promise<BuiltTx> {
    this.overrides(o);
    return this.builder().build(
      [guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }), deregisterWithdrawalScript(this.script)],
      { payer: ownerWallet },
    );
  }

  /** Send `stars` of NIGHT (1,000,000 Stars per NIGHT) to the vault's NIGHT address. Anyone may. */
  async depositNight(payer: TxWallet, stars: bigint): Promise<BuiltTx> {
    if (stars <= 0n) throw new Error("Send a positive amount of NIGHT, in Stars");
    return this.builder().build(
      [output({ address: this.nightAddress, value: [{ unit: this.nightUnit, quantity: stars.toString() }] })],
      { payer },
    );
  }

  private starsOf(u: UTxO): bigint {
    return BigInt(u.output.amount.find((a) => a.unit === this.nightUnit)?.quantity ?? "0");
  }

  /**
   * Everything at the NIGHT address: the outputs this client can spend (no
   * datum, or an inline one), those with the most NIGHT first, and those
   * locked with only a datum hash, which it cannot.
   */
  async holdings(): Promise<{ spendable: UTxO[]; hashOnly: UTxO[] }> {
    const all = await readAddressUTxOs(this.input.provider, this.nightAddress);
    const hashOnly = all.filter((u) => u.output.dataHash !== undefined && u.output.plutusData === undefined);
    const spendable = all
      .filter((u) => !hashOnly.includes(u))
      .map((u) => ({ ...u, output: { ...u.output, dataHash: undefined } }))
      .sort((x, y) => (this.starsOf(y) > this.starsOf(x) ? 1 : this.starsOf(y) < this.starsOf(x) ? -1 : 0));
    return { spendable, hashOnly };
  }

  /** The outputs at the NIGHT address this client can spend, those with the most NIGHT first. */
  async spendable(): Promise<UTxO[]> {
    return (await this.holdings()).spendable;
  }

  /** The entries at the mapping validator naming this link; pass a snapshot to reuse one read of its address. */
  async entries(snapshot?: MappingSnapshot): Promise<DustEntry[]> {
    if (snapshot) return snapshot.get(this.hash) ?? [];
    const utxos = await readAddressUTxOs(this.input.provider, this.mappingAddress);
    return mappingSnapshot(utxos, this.mappingHash).get(this.hash) ?? [];
  }

  /** The entries Midnight reads: those holding the mapping's auth token. Every decision goes by these. */
  async linked(snapshot?: MappingSnapshot): Promise<DustEntry[]> {
    return (await this.entries(snapshot)).filter((e) => e.authentic);
  }

  private async position(txHash: string, cache: Map<string, ChainPosition>): Promise<ChainPosition> {
    const known = cache.get(txHash);
    if (known) return known;
    const info = await this.input.provider.fetchTxInfo(txHash);
    const p = { slot: BigInt(info.slot), index: Number(info.index ?? 0) };
    cache.set(txHash, p);
    return p;
  }

  /** The NIGHT outputs, each marked against the single current link when there is one. */
  async nightOutputs(
    snapshot?: MappingSnapshot,
  ): Promise<{ night: NightOutput[]; others: UTxO[]; hashOnly: UTxO[]; linked: DustEntry[] }> {
    const linked = await this.linked(snapshot);
    const { spendable: all, hashOnly } = await this.holdings();
    const cache = new Map<string, ChainPosition>();
    const link = linked.length === 1 ? await this.position(linked[0]!.utxo.input.txHash, cache) : null;
    const night: NightOutput[] = [];
    for (const u of all) {
      const stars = this.starsOf(u);
      if (stars === 0n) continue;
      let current: boolean | null = null;
      if (link) {
        const p = await this.position(u.input.txHash, cache);
        current = p.slot > link.slot || (p.slot === link.slot && p.index >= link.index);
      }
      night.push({ utxo: u, stars, current });
    }
    return { night, others: all.filter((u) => this.starsOf(u) === 0n), hashOnly, linked };
  }

  /** What the link holds and names now; pass a snapshot to reuse one read of the mapping address. */
  async status(snapshot?: MappingSnapshot): Promise<DustLinkStatus> {
    const entries = await this.entries(snapshot);
    const { night, others, hashOnly, linked } = await this.nightOutputs(snapshot);
    return {
      nightAddress: this.nightAddress,
      stars: night.reduce((s, n) => s + n.stars, 0n),
      night,
      otherOutputs: others.length,
      hashOnly: { outputs: hashOnly.length, stars: hashOnly.reduce((s, u) => s + this.starsOf(u), 0n) },
      linked,
      stray: entries.filter((e) => !e.authentic),
      pending: night.filter((n) => n.current === false).length,
    };
  }

  /**
   * Spend the given NIGHT outputs and put them back in one, so Midnight
   * records the registration in force for it. Midnight's dApp moves the
   * registering wallet's NIGHT in each registration change; the same is done
   * here, under the link's own spend rule.
   */
  private rotateParts(night: UTxO[]) {
    if (night.length === 0) return [];
    const total = new Map<string, bigint>();
    for (const u of night) {
      for (const a of u.output.amount) total.set(a.unit, (total.get(a.unit) ?? 0n) + BigInt(a.quantity));
    }
    return [
      night.map((u) => spend.plutus({ utxo: u, script: this.script, redeemer: { data: mConStr0([]) } })),
      output({ address: this.nightAddress, value: [...total].map(([unit, q]) => ({ unit, quantity: q.toString() })) }),
    ];
  }

  private entryOutput(dustAddress: string, withToken: boolean) {
    return output({
      address: this.mappingAddress,
      value: [
        { unit: "lovelace", quantity: MAPPING_ENTRY_LOVELACE.toString() },
        ...(withToken ? [{ unit: this.mappingHash, quantity: "1" }] : []),
      ],
      datum: { type: "inline", data: mConStr0([mConStr1([this.hash]), dustAddress]) },
    });
  }

  /** The fleet and vault reference inputs a new entry or a move needs, after the client's own checks. */
  private async guards(o: DustLinkOverrides) {
    const fleet = this.vault.fleet;
    const snapshot = await fleet.fetch();
    const v = await this.vault.read();
    if (!o.unchecked) {
      if ((await fleet.read(snapshot)).frozen) throw new Error("The fleet is frozen: unfreeze it before linking an agent's DUST");
      if (!v) throw new Error(`Vault ${this.vault.deployment.name} is closed: its agent takes no DUST`);
    }
    return [referenceInput({ utxo: snapshot.utxo }), !o.withoutVault && v && referenceInput({ utxo: v.utxo })];
  }

  private withdrawPart() {
    return withdrawal.plutus({ script: this.script, redeemer: { data: mConStr0([]) }, amount: 0n });
  }

  /** The NIGHT outputs a link change rotates (the largest first, up to the batch) and how many it leaves. */
  private async changeBatch(o: DustLinkOverrides, b: DustBatch): Promise<{ take: UTxO[]; pending: number }> {
    const night = (await this.nightOutputs()).night;
    if (o.noRotation) return { take: [], pending: night.length };
    if (b.only) {
      const take = b.only.map((r) => night.find((n) => outRef(n.utxo) === r)?.utxo ?? null);
      if (take.some((u) => u === null)) throw new Error(`Not every named output holds NIGHT at ${this.nightAddress}: ${b.only.join(", ")}`);
      return { take: take as UTxO[], pending: night.length - take.length };
    }
    const take = night.slice(0, batchSize(b)).map((n) => n.utxo);
    return { take, pending: night.length - take.length };
  }

  /**
   * Link the vault's NIGHT to a DUST address (bech32m or hex), the agent's on
   * Midnight: mint the mapping's auth token, lock the entry and rotate up to a
   * batch of NIGHT outputs. Owner only, with the fleet running and the vault
   * on chain. A non-zero `pending` means the rest still has to be rotated.
   */
  async link(ownerWallet: TxWallet, dustAddress: string, b: DustBatch = {}, o: DustLinkOverrides = {}): Promise<DustChange> {
    this.overrides(o);
    const key = dustKeyBytes(dustAddress);
    if (!o.unchecked) {
      if ((await this.linked()).length > 0) throw new Error("This vault's DUST is already linked: move or remove the link instead");
      if ((await this.nightOutputs()).night.length === 0) throw new Error(`No NIGHT (${this.nightUnit}) at ${this.nightAddress}: send it there first`);
    }
    const extra = Math.max((o.entries ?? 1) - 1, 0);
    const { take, pending } = await this.changeBatch(o, b);
    const built = await this.builder().build(
      [
        // The entry first: the mapping validator reads the first output at its address.
        this.entryOutput(key, true),
        Array.from({ length: extra }, () => this.entryOutput(key, false)),
        mint.plutus({ script: this.mapping, redeemer: { data: mConStr0([]) }, assets: { "": 1n } }),
        this.withdrawPart(),
        guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }),
        await this.guards(o),
        this.rotateParts(take),
      ],
      { payer: ownerWallet },
    );
    return { built, rotated: take.length, pending };
  }

  /** The single link, or an error naming the conflict and how to clear it. */
  private async onlyEntry(): Promise<DustEntry> {
    const entries = await this.linked();
    if (entries.length === 0) throw new Error("This vault's DUST is not linked");
    if (entries.length > 1) {
      throw new Error(
        `${entries.length} entries name this link, so Midnight treats it as ambiguous; remove all but one by reference (dust-remove <name> <txHash#index>): ` +
          entries.map(refOf).join(", "),
      );
    }
    return entries[0]!;
  }

  /**
   * Move the link to another DUST address (bech32m or hex): spend the entry
   * and recreate it with the same token and the new address, rotating up to a
   * batch of NIGHT outputs. Owner only, with the fleet running and the vault
   * on chain. NIGHT outputs it leaves (`pending`) keep generating for the old
   * address until rotated. Midnight's validator needs its own withdraw-0 here,
   * so its stake credential must be registered on the network.
   */
  async move(ownerWallet: TxWallet, dustAddress: string, b: DustBatch = {}, o: DustLinkOverrides = {}): Promise<DustChange> {
    this.overrides(o);
    const key = dustKeyBytes(dustAddress);
    const entry = await this.onlyEntry();
    const { take, pending } = await this.changeBatch(o, b);
    const built = await this.builder().build(
      [
        // The mapping validator's withdraw-0 pairs each spent entry with the
        // outputs in order, so the new entry must come first.
        this.entryOutput(key, true),
        spend.plutus({ utxo: entry.utxo, script: this.mapping, redeemer: { data: mConStr0([]) } }),
        withdrawal.plutus({ script: this.mapping, redeemer: { data: mConStr0([]) }, amount: 0n }),
        this.withdrawPart(),
        guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }),
        await this.guards(o),
        this.rotateParts(take),
      ],
      { payer: ownerWallet },
    );
    return { built, rotated: take.length, pending };
  }

  /**
   * Rotate NIGHT outputs created before the current link, up to a batch, so
   * they generate for the current DUST address. Owner only; repeat while
   * `pending` is above 0. `refs` ("txHash#index") rotates exactly those
   * outputs instead, whatever their marking: the outputs a conflict left
   * without a single recipient look current once it is resolved.
   */
  async rotate(ownerWallet: TxWallet, b: DustBatch = {}, refs: string[] = []): Promise<DustChange> {
    await this.onlyEntry();
    const night = (await this.nightOutputs()).night;
    const refOfOutput = (n: NightOutput) => `${n.utxo.input.txHash}#${n.utxo.input.outputIndex}`;
    for (const r of refs) {
      if (!night.some((n) => refOfOutput(n) === r)) throw new Error(`No NIGHT output ${r} at ${this.nightAddress}`);
    }
    const stale = refs.length > 0 ? night.filter((n) => refs.includes(refOfOutput(n))) : night.filter((n) => n.current === false);
    if (stale.length === 0) throw new Error("Every NIGHT output was created under the current link: nothing to rotate");
    const take = stale.slice(0, batchSize(b)).map((n) => n.utxo);
    const built = await this.builder().build(
      [this.rotateParts(take), guard.pubKey({ keyHash: this.vault.deployment.owner })],
      { payer: ownerWallet },
    );
    return { built, rotated: take.length, pending: stale.length - take.length, left: stale.slice(take.length).map(refOfOutput) };
  }

  /**
   * Remove a link entry: spend it and burn its token. Owner only; allowed
   * while the fleet is frozen. It moves no NIGHT, so it always fits one small
   * transaction, and Midnight records no address for NIGHT created from then
   * on. NIGHT outputs already here keep generating for the removed address
   * until taken back. `entryRef` ("txHash#index") picks one entry when several
   * conflict.
   *
   * Removing one of two conflicting entries leaves a single link, but NIGHT
   * created while more than one stood had no single recipient on Midnight
   * and, being newer than the remaining entry, would look current to every
   * later read. So that removal re-creates every NIGHT output made since the
   * remaining entry (earlier entries may already be gone, so no narrower
   * window is known), all in the same transaction; when they do not fit the
   * batch it is refused, and the owner takes NIGHT back first (dust-take
   * works during a conflict). Removing one of three or more leaves a
   * conflict, so it moves no NIGHT.
   */
  async remove(ownerWallet: TxWallet, entryRef?: string, o: DustLinkOverrides = {}, b: DustBatch = {}): Promise<DustChange> {
    this.overrides(o);
    let entry: DustEntry;
    let uncertain: NightOutput[] = [];
    if (entryRef !== undefined) {
      const linked = await this.linked();
      const found = linked.find((e) => refOf(e) === entryRef);
      if (!found) throw new Error(`No linked entry ${entryRef} names this link`);
      entry = found;
      if (linked.length === 2 && !o.noRotation) {
        const cache = new Map<string, ChainPosition>();
        const survivor = linked.find((e) => e !== found)!;
        const start = await this.position(survivor.utxo.input.txHash, cache);
        for (const n of (await this.nightOutputs()).night) {
          const p = await this.position(n.utxo.input.txHash, cache);
          if (p.slot > start.slot || (p.slot === start.slot && p.index >= start.index)) uncertain.push(n);
        }
        if (uncertain.length > batchSize(b)) {
          throw new Error(
            `${uncertain.length} NIGHT outputs were made during the conflict, more than one transaction of ${batchSize(b)} re-creates: ` +
              "take NIGHT back first (dust-take), or pass a larger batch",
          );
        }
      }
    } else {
      entry = await this.onlyEntry();
    }
    const take = uncertain;
    const built = await this.builder().build(
      [
        spend.plutus({ utxo: entry.utxo, script: this.mapping, redeemer: { data: mConStr0([]) } }),
        mint.plutus({ script: this.mapping, redeemer: { data: mConStr1([]) }, assets: { "": -1n } }),
        this.withdrawPart(),
        guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }),
        this.rotateParts(take.map((n) => n.utxo)),
      ],
      { payer: ownerWallet },
    );
    return { built, rotated: take.length, pending: 0 };
  }

  /**
   * Take back up to a batch of outputs from the NIGHT address, NIGHT first, to
   * the payer's change: spending a NIGHT output ends its generation. Owner
   * only, frozen or not, and with the vault closed. Repeat while `left` is
   * above 0; pass a smaller batch when one does not fit a transaction.
   */
  async takeNight(
    ownerWallet: TxWallet,
    b: DustBatch = {},
    o: DustLinkOverrides = {},
  ): Promise<{ built: BuiltTx; taken: number; left: number; hashOnly: number }> {
    this.overrides(o);
    const { spendable: all, hashOnly } = await this.holdings();
    if (all.length === 0) {
      throw new Error(
        `Nothing this client can take back at ${this.nightAddress}` +
          (hashOnly.length > 0 ? `; ${hashOnly.length} output(s) locked with only a datum hash stay there and keep generating` : ""),
      );
    }
    const take = all.slice(0, batchSize(b));
    const built = await this.builder().build(
      [
        take.map((u) => spend.plutus({ utxo: u, script: this.script, redeemer: { data: mConStr0([]) } })),
        guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }),
      ],
      { payer: ownerWallet },
    );
    return { built, taken: take.length, left: all.length - take.length, hashOnly: hashOnly.length };
  }
}

/** An entry's reference, "txHash#index". */
export function refOf(e: DustEntry): string {
  return `${e.utxo.input.txHash}#${e.utxo.input.outputIndex}`;
}

function batchSize(b: DustBatch): number {
  const n = b.maxInputs ?? MAX_NIGHT_INPUTS;
  if (!Number.isInteger(n) || n < 1) throw new Error("A batch spends at least one output");
  return n;
}

/**
 * Register Midnight's mapping stake credential on a local devnet: a move runs
 * its withdraw-0. Midnight's networks already have it registered.
 */
export async function registerMappingStake(input: ChainInput, payer: TxWallet): Promise<BuiltTx> {
  if (dustNetworkOf(input) !== "devnet") throw new Error("Midnight's mapping stake credential is registered here only on a local devnet");
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  return builder.build([registerWithdrawalScript(midnightMappingScript())], { payer });
}
