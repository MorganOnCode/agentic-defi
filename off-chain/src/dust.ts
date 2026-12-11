import {
  applyCborEncoding,
  applyParamsToScript,
  type BuiltTx,
  deserializeDatum,
  guard,
  mConStr0,
  mConStr1,
  mint,
  output,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";
import { deregisterWithdrawalScript, registerWithdrawalScript, SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs";

import { bundledBlueprint, findValidator } from "./blueprint.js";
import { MAPPING_ENTRY_LOVELACE, MIDNIGHT_MAPPING_TESTNET_CODE } from "./midnight-mapping.js";
import { type ChainInput, VAULT_TOKEN_NAME, type Vault } from "./vault.js";

// The Midnight DUST link (spec/agent-vault.md, "Midnight DUST link"): the
// owner's NIGHT sits at an address whose payment and stake parts are the
// vault's `dust_link` script, and a mapping entry at Midnight's mapping
// validator names that script, so the NIGHT's DUST goes to the agent's
// Midnight DUST address. Only the owner links, moves, removes or takes the
// NIGHT back. Browser-safe, like vault.ts.

/** Midnight's mapping validator, test-network build: the same script, and hash, on every network it is put on. */
export function midnightMappingScript(): PlutusScript {
  // Wrapped once more, as applyParamsToScript returns code: resolveScriptHash
  // hashes the code as given, and the blueprint's single wrapping would give
  // another hash than the one on chain.
  return { code: applyCborEncoding(MIDNIGHT_MAPPING_TESTNET_CODE), version: "V3" };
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

/**
 * A DUST address as the mapping datum holds it, in lowercase hex. Midnight's
 * validator takes at most 33 bytes; the entries on preprod hold 33 (and two
 * older ones 32), so those two lengths are the ones accepted here.
 */
export function assertDustAddress(hex: string): void {
  if (!/^(?:[0-9a-f]{64}|[0-9a-f]{66})$/.test(hex)) {
    throw new Error(`A DUST address must be 32 or 33 bytes in lowercase hex; got "${hex}"`);
  }
}

/**
 * Test cNIGHT on Cardano preprod, the NIGHT this link counts: Midnight's test
 * mint policy named in its preprod chain spec, with an empty asset name.
 */
export const PREPROD_NIGHT_UNIT = "d2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1";

/**
 * The most outputs at the NIGHT address one transaction spends. Each is a
 * script input, so a transaction spending all of them could outgrow the
 * ledger's size or execution limits; taking NIGHT back is repeated instead.
 */
export const MAX_NIGHT_INPUTS = 10;

/** Every output at a mapping validator: read once and shared by every vault's link. */
export async function mappingUtxos(input: ChainInput, networkId: 0 | 1, mapping = midnightMappingScript()): Promise<UTxO[]> {
  const address = serializeAddressObj(scriptAddress(resolveScriptHash(mapping.code, mapping.version)), networkId);
  return input.provider.fetchAddressUTxOs(address);
}

/** Overrides that build what the client would refuse, for the devnet attack tests. */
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
  /** Spend at most this many NIGHT-address outputs (default MAX_NIGHT_INPUTS). */
  maxInputs?: number;
};

export type DustLinkOptions = {
  /** Midnight's mapping validator; its test-network build by default. */
  mapping?: PlutusScript;
  /** The NIGHT unit (policy id + asset name); preprod's test cNIGHT by default. A devnet passes its stand-in. */
  nightUnit?: string;
};

/** What a vault's link holds and names now. */
export type DustLinkStatus = {
  nightAddress: string;
  /** NIGHT held at the NIGHT address, and in how many outputs. */
  night: bigint;
  nightOutputs: number;
  /** Outputs there holding no NIGHT: the owner's to take back, never counted. */
  otherOutputs: number;
  /** Entries with the mapping's auth token: the link Midnight reads. */
  linked: DustEntry[];
  /** Entries naming the link without the token, which Midnight ignores. */
  stray: DustEntry[];
};

export class DustLink {
  readonly mapping: PlutusScript;
  readonly nightUnit: string;

  constructor(
    readonly input: ChainInput,
    readonly vault: Vault,
    options: DustLinkOptions = {},
  ) {
    // The mapping bytecode here is Midnight's test-network build; its
    // mainnet validator is another script, with another address.
    if (vault.networkId !== 0) throw new Error("The DUST link runs on Cardano test networks only: Midnight's mainnet mapping validator is a different script");
    this.mapping = options.mapping ?? midnightMappingScript();
    this.nightUnit = options.nightUnit ?? PREPROD_NIGHT_UNIT;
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
    return serializeAddressObj(scriptAddress(this.hash, this.hash, true), this.vault.networkId);
  }

  get mappingAddress(): string {
    return serializeAddressObj(scriptAddress(this.mappingHash), this.vault.networkId);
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
    return this.builder().build(
      [guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }), deregisterWithdrawalScript(this.script)],
      { payer: ownerWallet },
    );
  }

  /** Send `quantity` NIGHT to the vault's NIGHT address. Anyone may. */
  async depositNight(payer: TxWallet, quantity: bigint): Promise<BuiltTx> {
    if (quantity <= 0n) throw new Error("Send a positive amount of NIGHT");
    return this.builder().build(
      [output({ address: this.nightAddress, value: [{ unit: this.nightUnit, quantity: quantity.toString() }] })],
      { payer },
    );
  }

  private nightOf(u: UTxO): bigint {
    return BigInt(u.output.amount.find((a) => a.unit === this.nightUnit)?.quantity ?? "0");
  }

  /**
   * The outputs at the NIGHT address this client can spend (no datum, or an
   * inline one), those holding the most NIGHT first.
   */
  async spendable(): Promise<UTxO[]> {
    const all = await this.input.provider.fetchAddressUTxOs(this.nightAddress);
    return all
      .filter((u) => u.output.dataHash === undefined || u.output.plutusData !== undefined)
      .map((u) => ({ ...u, output: { ...u.output, dataHash: undefined } }))
      .sort((a, b) => (this.nightOf(b) > this.nightOf(a) ? 1 : this.nightOf(b) < this.nightOf(a) ? -1 : 0));
  }

  /** The spendable outputs holding NIGHT. */
  async nightUtxos(): Promise<UTxO[]> {
    return (await this.spendable()).filter((u) => this.nightOf(u) > 0n);
  }

  /** The entries at the mapping validator naming this link; pass `utxos` to reuse one read of its address. */
  async entries(utxos?: UTxO[]): Promise<DustEntry[]> {
    const token = this.mappingHash;
    const hash = this.hash;
    const found: DustEntry[] = [];
    for (const u of utxos ?? (await this.input.provider.fetchAddressUTxOs(this.mappingAddress))) {
      const d = u.output.plutusData ? decodeMappingDatum(u.output.plutusData) : null;
      if (d?.script !== hash) continue;
      found.push({
        // As for the vault output: an inline datum makes the hash redundant,
        // and Yaci can report one Mesh then refuses to spend.
        utxo: { ...u, output: { ...u.output, dataHash: undefined } },
        dustAddress: d.dustAddress,
        authentic: u.output.amount.some((a) => a.unit === token && a.quantity === "1"),
      });
    }
    return found;
  }

  /** The entries Midnight reads: those holding the mapping's auth token. Every decision goes by these. */
  async linked(utxos?: UTxO[]): Promise<DustEntry[]> {
    return (await this.entries(utxos)).filter((e) => e.authentic);
  }

  /** What the link holds and names now; pass `mapping` to reuse one read of the mapping address. */
  async status(mapping?: UTxO[]): Promise<DustLinkStatus> {
    let night = 0n;
    let nightOutputs = 0;
    let otherOutputs = 0;
    for (const u of await this.input.provider.fetchAddressUTxOs(this.nightAddress)) {
      const q = this.nightOf(u);
      night += q;
      if (q > 0n) nightOutputs++;
      else otherOutputs++;
    }
    const entries = await this.entries(mapping);
    return {
      nightAddress: this.nightAddress,
      night,
      nightOutputs,
      otherOutputs,
      linked: entries.filter((e) => e.authentic),
      stray: entries.filter((e) => !e.authentic),
    };
  }

  /**
   * Spend up to MAX_NIGHT_INPUTS NIGHT outputs, the largest first, and put
   * them back in one. Midnight's dApp moves the registering wallet's NIGHT in
   * each registration change; the same is done here, under the link's own
   * spend rule, and repeated changes gather the NIGHT into fewer outputs.
   */
  private async rotate(o: DustLinkOverrides) {
    if (o.noRotation) return [];
    const night = (await this.nightUtxos()).slice(0, o.maxInputs ?? MAX_NIGHT_INPUTS);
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

  /**
   * Link the vault's NIGHT to `dustAddress`, the agent's Midnight DUST address
   * (hex): mint the mapping's auth token and lock the entry. Owner only, with
   * the fleet running and the vault on chain.
   */
  async link(ownerWallet: TxWallet, dustAddress: string, o: DustLinkOverrides = {}): Promise<BuiltTx> {
    assertDustAddress(dustAddress);
    if (!o.unchecked) {
      if ((await this.linked()).length > 0) throw new Error("This vault's DUST is already linked: move or remove the link instead");
      if ((await this.nightUtxos()).length === 0) throw new Error(`No NIGHT (${this.nightUnit}) at ${this.nightAddress}: send it there first`);
    }
    const extra = Math.max((o.entries ?? 1) - 1, 0);
    return this.builder().build(
      [
        // The entry first: the mapping validator reads the first output at its address.
        this.entryOutput(dustAddress, true),
        Array.from({ length: extra }, () => this.entryOutput(dustAddress, false)),
        mint.plutus({ script: this.mapping, redeemer: { data: mConStr0([]) }, assets: { "": 1n } }),
        this.withdrawPart(),
        guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }),
        await this.guards(o),
        await this.rotate(o),
      ],
      { payer: ownerWallet },
    );
  }

  private async onlyEntry(): Promise<DustEntry> {
    const entries = await this.linked();
    if (entries.length !== 1) throw new Error(`Expected one linked entry for this vault, found ${entries.length}`);
    return entries[0]!;
  }

  /**
   * Move the link to another DUST address: spend the entry and recreate it
   * with the same token and the new address. Owner only, with the fleet
   * running and the vault on chain. Midnight's validator needs its own
   * withdraw-0 here, so its stake credential must be registered on the network.
   */
  async move(ownerWallet: TxWallet, dustAddress: string, o: DustLinkOverrides = {}): Promise<BuiltTx> {
    assertDustAddress(dustAddress);
    const entry = await this.onlyEntry();
    return this.builder().build(
      [
        // The mapping validator's withdraw-0 pairs each spent entry with the
        // outputs in order, so the new entry must come first.
        this.entryOutput(dustAddress, true),
        spend.plutus({ utxo: entry.utxo, script: this.mapping, redeemer: { data: mConStr0([]) } }),
        withdrawal.plutus({ script: this.mapping, redeemer: { data: mConStr0([]) }, amount: 0n }),
        this.withdrawPart(),
        guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }),
        await this.guards(o),
        await this.rotate(o),
      ],
      { payer: ownerWallet },
    );
  }

  /**
   * Remove the link: spend the entry and burn its token. Owner only; allowed
   * while the fleet is frozen. It moves no NIGHT, so its size never depends
   * on how many outputs the NIGHT address holds.
   */
  async remove(ownerWallet: TxWallet, o: DustLinkOverrides = {}): Promise<BuiltTx> {
    const entry = await this.onlyEntry();
    return this.builder().build(
      [
        spend.plutus({ utxo: entry.utxo, script: this.mapping, redeemer: { data: mConStr0([]) } }),
        mint.plutus({ script: this.mapping, redeemer: { data: mConStr1([]) }, assets: { "": -1n } }),
        this.withdrawPart(),
        guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }),
      ],
      { payer: ownerWallet },
    );
  }

  /**
   * Take back up to MAX_NIGHT_INPUTS outputs from the NIGHT address, NIGHT
   * first, to the payer's change. Owner only, frozen or not, and with the
   * vault closed. Repeat while `left` is above 0.
   */
  async takeNight(ownerWallet: TxWallet, o: DustLinkOverrides = {}): Promise<{ built: BuiltTx; taken: number; left: number }> {
    const all = await this.spendable();
    if (all.length === 0) throw new Error(`Nothing to take back at ${this.nightAddress}`);
    const take = all.slice(0, o.maxInputs ?? MAX_NIGHT_INPUTS);
    const built = await this.builder().build(
      [
        take.map((u) => spend.plutus({ utxo: u, script: this.script, redeemer: { data: mConStr0([]) } })),
        guard.pubKey({ keyHash: o.signer ?? this.vault.deployment.owner }),
      ],
      { payer: ownerWallet },
    );
    return { built, taken: take.length, left: all.length - take.length };
  }
}

/**
 * Register a mapping validator's own stake credential: a move runs its
 * withdraw-0. Midnight's networks have it registered; a local devnet needs
 * this once.
 */
export async function registerMappingStake(input: ChainInput, payer: TxWallet, mapping = midnightMappingScript()): Promise<BuiltTx> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  return builder.build([registerWithdrawalScript(mapping)], { payer });
}
