// The DUST link's reading of Midnight's mapping entries (spec/agent-vault.md,
// "Midnight DUST link"): the link targets Midnight's real preprod validator,
// and it counts only entries naming a Script credential, never a key one.

import { mConStr0, mConStr1, resolveScriptHash, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { assertDustAddress, decodeMappingDatum, midnightMappingScript } from "./dust.js";

// Read from Cardano preprod at Midnight's mapping validator: a registration
// made with Midnight's own dApp, which names a stake key, and the 33-byte
// DUST address it holds.
const PREPROD_KEY_ENTRY =
  "d8799fd8799f581c2b70eca09f4c101ec849f874f76188414eb837a14ea47a5aca80b680ff582173d40ac380a646d56d74b1557cf15e682a57bab3c15747175f3be644121d832619ff";
const PREPROD_DUST_ADDRESS = "73d40ac380a646d56d74b1557cf15e682a57bab3c15747175f3be644121d832619";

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

  it("accepts the DUST address lengths preprod entries hold, and nothing else", () => {
    expect(() => assertDustAddress(PREPROD_DUST_ADDRESS)).not.toThrow();
    expect(() => assertDustAddress(PREPROD_DUST_ADDRESS.slice(2))).not.toThrow();
    expect(() => assertDustAddress(PREPROD_DUST_ADDRESS + "00")).toThrow(/32 or 33 bytes/);
    expect(() => assertDustAddress("mn_dust_preprod1")).toThrow(/32 or 33 bytes/);
  });
});
