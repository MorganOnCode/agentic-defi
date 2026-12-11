// The DUST link's reading of Midnight's mapping entries and DUST addresses
// (spec/agent-vault.md, "Midnight DUST link"): the link targets Midnight's
// real preprod validator, counts only entries naming a Script credential,
// runs on preprod only, and refuses a DUST address Midnight's node would skip.

import { readFileSync } from "node:fs";

import { applyCborEncoding, type IFetcher, KoiosProvider, mConStr0, mConStr1, resolveScriptHash, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { contextOf, parseDeployment } from "./deployment.js";
import { decodeMappingDatum, DustLink, midnightMappingScript, mintTestNight, readAddressUTxOs } from "./dust.js";
import { bech32mEncode, dustAddressText, dustKeyBytes, formatNight } from "./dust-key.js";
import { TEST_CNIGHT_PREPROD_CODE } from "./midnight-mapping.js";
import { Vault } from "./vault.js";

// Read from Cardano preprod at Midnight's mapping validator: a registration
// made with Midnight's own dApp, which names a stake key, and the 33-byte
// DUST address it holds.
const PREPROD_KEY_ENTRY =
  "d8799fd8799f581c2b70eca09f4c101ec849f874f76188414eb837a14ea47a5aca80b680ff582173d40ac380a646d56d74b1557cf15e682a57bab3c15747175f3be644121d832619ff";
const PREPROD_DUST_ADDRESS = "73d40ac380a646d56d74b1557cf15e682a57bab3c15747175f3be644121d832619";
// Two more entries read there. One holds 33 bytes of the right shape whose
// scalar is above the BLS12-381 field order, which Midnight's node skips.
// The other holds a bech32m DUST address as text, decoded here by hand.
const PREPROD_OUT_OF_RANGE = "736f6af997418f523640f515f8e8d2a2f5297bf214cc5152c9fd7471542f31b6ed";
const PREPROD_BECH32M = "mn_dust_preprod1wv89z9rnl07fqlcgr4r9jrnp9kgea5fxfte2qr7f7fk52sdrqfcsc8zkfrp";
const PREPROD_BECH32M_BYTES = "730e511473fbfc907f081d46590e612d919ed1264af2a00fc9f26d4541a302710c";

describe("Midnight DUST link", () => {
  it("uses the script that locks Midnight's preprod mapping entries", () => {
    // addr_test1wplxjzranravtp574s2wz00md7vz9rzpucu252je68u9a8qzjheng, from
    // Midnight's preprod chain spec; its payment part is this hash.
    const m = midnightMappingScript();
    expect(resolveScriptHash(m.code, m.version)).toBe("7e69087d98fac5869eac14e13dfb6f98228c41e638aa2a59d1f85e9c");
  });

  it("does not read a key-credential entry as a link", () => {
    expect(decodeMappingDatum(PREPROD_KEY_ENTRY)).toBeNull();
  });

  it("reads a Script-credential entry's script and DUST address", () => {
    const script = "d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0";
    const cbor = serializeData(mConStr0([mConStr1([script]), PREPROD_DUST_ADDRESS]));
    expect(decodeMappingDatum(cbor)).toEqual({ script, dustAddress: PREPROD_DUST_ADDRESS });
  });

  // The vaults this project deployed on preprod. The provider is never read:
  // building a link and its addresses touches no chain.
  const d = parseDeployment(readFileSync(new URL("../../deployments/preprod.json", import.meta.url), "utf-8"));
  const provider = {} as IFetcher as never;
  const vault = (network: "mainnet" | "preprod" | "preview") => new Vault({ provider, network }, d.vaults[0]!, contextOf(d));

  it("runs on preprod and refuses mainnet and other networks, where Midnight's mapping validator differs", () => {
    expect(() => new DustLink({ provider, network: "mainnet" }, vault("mainnet"))).toThrow(/runs on Cardano preprod/);
    expect(() => new DustLink({ provider, network: "preview" }, vault("preview"))).toThrow(/runs on Cardano preprod/);
    expect(() => new DustLink({ provider, network: "preprod" }, vault("mainnet"))).toThrow(/same network/);
    expect(new DustLink({ provider, network: "preprod" }, vault("preprod")).mappingAddress).toBe(
      "addr_test1wplxjzranravtp574s2wz00md7vz9rzpucu252je68u9a8qzjheng",
    );
  });

  it("counts only test cNIGHT on preprod: a stand-in unit is for a local devnet", () => {
    const link = () => new DustLink({ provider, network: "preprod" }, vault("preprod"), { nightUnit: "ab".repeat(28) + "4e49474854" });
    expect(link).toThrow(/Only a local devnet/);
    expect(new DustLink({ provider, network: "preprod" }, vault("preprod")).nightUnit).toBe("d2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1");
  });

  // Review of the preprod registration: minting must be pinned to preprod,
  // since network id 0 alone also matches preview and a local devnet.
  it("mints test cNIGHT under Midnight's preprod policy, and on preprod only", async () => {
    expect(resolveScriptHash(applyCborEncoding(TEST_CNIGHT_PREPROD_CODE), "V3")).toBe("d2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1");
    const payer = {} as never;
    await expect(mintTestNight({ provider, network: "preview" }, payer, 1_000_000n)).rejects.toThrow(/preprod only/);
    await expect(mintTestNight({ provider, network: "mainnet" }, payer, 1_000_000n)).rejects.toThrow(/preprod only/);
  });

  // Review finding koios-empty-is-not-unregistered: Mesh's Koios provider
  // answers [] when its request fails, which would read as "no link yet".
  it("refuses to read an address the provider could not reach as empty", async () => {
    const down = new KoiosProvider("preprod");
    (down as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL = "http://127.0.0.1:9/koios/api/v1";
    const mappingAddress = "addr_test1wplxjzranravtp574s2wz00md7vz9rzpucu252je68u9a8qzjheng";
    expect(await down.fetchAddressUTxOs(mappingAddress), "Mesh's own read hides the failure").toEqual([]);
    await expect(readAddressUTxOs(down, mappingAddress)).rejects.toThrow(/Could not read/);
  });

  // Review finding strict-negative-provider-state: only Koios's documented
  // empty replies count as an empty address; any other shape stops.
  it("counts only a documented empty reply as an empty address", async () => {
    const koios = (reply: unknown) => {
      const p = new KoiosProvider("preprod");
      Object.assign(p, { fetchAddressUTxOs: async () => [], post: async () => reply });
      return p;
    };
    const address = "addr_test1xplfqw270q3hnghgmzmt7dy06hczpdzgasvsd4l8q2jjzsn7jqu4u7pr0x3w3k9khu6gl40syz6y3mqeqmt7wq49y9pqqtsuq8";
    expect(await readAddressUTxOs(koios([]), address), "an address Koios has never seen").toEqual([]);
    expect(await readAddressUTxOs(koios([{ address, utxo_set: [] }]), address), "an address with nothing left").toEqual([]);
    await expect(readAddressUTxOs(koios([{ address, balance: "0" }]), address), "no utxo_set").rejects.toThrow(/not a readable empty answer/);
    await expect(readAddressUTxOs(koios({ error: "rate limited" }), address), "not a list").rejects.toThrow(/not a readable empty answer/);
  });

  it("takes a DUST address Midnight's node accepts, as hex or bech32m", () => {
    expect(dustKeyBytes(PREPROD_DUST_ADDRESS)).toBe(PREPROD_DUST_ADDRESS);
    expect(dustKeyBytes(PREPROD_BECH32M)).toBe(PREPROD_BECH32M_BYTES);
    expect(dustAddressText(PREPROD_BECH32M_BYTES)).toBe(PREPROD_BECH32M);
  });

  it("refuses a DUST address Midnight's node would skip, before anything is paid", () => {
    expect(() => dustKeyBytes(PREPROD_OUT_OF_RANGE)).toThrow(/not a DUST public key/);
    expect(() => dustKeyBytes(PREPROD_DUST_ADDRESS.slice(2))).toThrow(/not a DUST public key/);
    expect(() => dustKeyBytes(PREPROD_DUST_ADDRESS + "00")).toThrow(/not a DUST public key/);
    expect(() => dustKeyBytes(PREPROD_BECH32M.slice(0, -1) + "q")).toThrow(/not a valid bech32m/);
    expect(() => dustKeyBytes(bech32mEncode("mn_dust_preview", PREPROD_BECH32M_BYTES))).toThrow(/mn_dust_preview address/);
  });

  it("shows Stars as NIGHT, exact to the Star", () => {
    expect(formatNight(1_005_000n)).toBe("1.005 NIGHT");
    expect(formatNight(1_000_000n)).toBe("1 NIGHT");
    expect(formatNight(1n)).toBe("0.000001 NIGHT");
  });
});
