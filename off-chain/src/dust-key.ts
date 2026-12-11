// Midnight DUST addresses and NIGHT amounts, as the DUST link reads and
// writes them. Browser-safe, with no dependency beyond the language.
//
// A DUST address's bytes are the ledger's DustPublicKey, a BLS12-381 scalar,
// in SCALE compact encoding: 33 bytes, a 0x73 tag and the 32-byte little-endian
// value. Midnight's wallets show it as bech32m with the network's prefix, such
// as "mn_dust_preprod1...", whose data is those same bytes. Midnight's node
// skips an entry whose key does not decode to a scalar below the field order,
// so the link refuses such a key before anyone pays to register it.

/** The BLS12-381 scalar field order: a DustPublicKey is below it. */
const BLS12_381_R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;

/** The bech32m prefix of a DUST address on Midnight's preprod network. */
export const PREPROD_DUST_PREFIX = "mn_dust_preprod";

/** Stars per NIGHT: cNIGHT amounts on Cardano are counted in Stars. */
export const STARS_PER_NIGHT = 1_000_000n;

// ------------------------------------------------------------ bech32m (BIP-350)

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32M_CONST = 0x2bc830a3;

function polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i]!;
  }
  return chk >>> 0;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

function convertBits(data: number[], from: number, to: number, pad: boolean): number[] | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || ((acc << (to - bits)) & max) !== 0) {
    return null;
  }
  return out;
}

/** The prefix and bytes (hex) of a bech32m string, or null when it is not one. */
export function bech32mDecode(text: string): { prefix: string; hex: string } | null {
  const s = text.trim();
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return null;
  const lower = s.toLowerCase();
  const sep = lower.lastIndexOf("1");
  if (sep < 1 || sep + 7 > lower.length) return null;
  const prefix = lower.slice(0, sep);
  const words: number[] = [];
  for (const c of lower.slice(sep + 1)) {
    const v = CHARSET.indexOf(c);
    if (v < 0) return null;
    words.push(v);
  }
  if (polymod([...hrpExpand(prefix), ...words]) !== BECH32M_CONST) return null;
  const bytes = convertBits(words.slice(0, -6), 5, 8, false);
  if (!bytes) return null;
  return { prefix, hex: bytes.map((b) => b.toString(16).padStart(2, "0")).join("") };
}

export function bech32mEncode(prefix: string, hex: string): string {
  const bytes = (hex.match(/../g) ?? []).map((b) => parseInt(b, 16));
  const words = convertBits(bytes, 8, 5, true)!;
  const mod = polymod([...hrpExpand(prefix), ...words, 0, 0, 0, 0, 0, 0]) ^ BECH32M_CONST;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return prefix + "1" + [...words, ...checksum].map((w) => CHARSET[w]).join("");
}

// ------------------------------------------------------------ DUST public keys

/**
 * The scalar a DUST address's bytes encode, or null when they are not one
 * canonical SCALE compact integer below the field order.
 */
export function dustKeyScalar(hex: string): bigint | null {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return null;
  const b = (hex.match(/../g) ?? []).map((x) => parseInt(x, 16));
  const le = (from: number, to: number) => {
    let v = 0n;
    for (let i = to - 1; i >= from; i--) v = (v << 8n) | BigInt(b[i]!);
    return v;
  };
  const mode = b[0]! & 3;
  let value: bigint;
  let length: number;
  if (mode === 0) {
    [value, length] = [BigInt(b[0]! >> 2), 1];
  } else if (mode === 1) {
    [value, length] = [le(0, 2) >> 2n, 2];
    if (value < 1n << 6n) return null;
  } else if (mode === 2) {
    [value, length] = [le(0, 4) >> 2n, 4];
    if (value < 1n << 14n) return null;
  } else {
    const n = (b[0]! >> 2) + 4;
    length = 1 + n;
    if (b.length !== length || b[n] === 0) return null;
    value = le(1, length);
    if (value < 1n << 30n) return null;
  }
  if (b.length !== length || value >= BLS12_381_R) return null;
  return value;
}

/**
 * A DUST address, given as Midnight's bech32m text or as the hex bytes a
 * mapping entry holds, as those bytes. Refuses anything Midnight's node would
 * skip: another network's prefix, bytes that are not a DUST public key, or a
 * key outside the scalar field.
 */
export function dustKeyBytes(address: string, prefix = PREPROD_DUST_PREFIX): string {
  const text = address.trim();
  let hex = text.toLowerCase();
  if (text.toLowerCase().startsWith("mn_")) {
    const d = bech32mDecode(text);
    if (!d) throw new Error(`"${text}" is not a valid bech32m DUST address`);
    if (d.prefix !== prefix) throw new Error(`"${text}" is a ${d.prefix} address; this network takes ${prefix} addresses`);
    hex = d.hex;
  }
  if (dustKeyScalar(hex) === null) {
    throw new Error(`"${text}" is not a DUST public key Midnight accepts (a scalar below the BLS12-381 field order, SCALE-encoded)`);
  }
  return hex;
}

// ------------------------------------------------------------ NIGHT amounts

/** An amount in Stars as NIGHT, exact to the Star: 1005000 -> "1.005 NIGHT". */
export function formatNight(stars: bigint): string {
  const sign = stars < 0n ? "-" : "";
  const abs = stars < 0n ? -stars : stars;
  const whole = abs / STARS_PER_NIGHT;
  const frac = (abs % STARS_PER_NIGHT).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${whole}${frac ? `.${frac}` : ""} NIGHT`;
}

/** A DUST address's bytes (hex) as Midnight shows it: bech32m when they are a valid key, the hex otherwise. */
export function dustAddressText(hex: string, prefix = PREPROD_DUST_PREFIX): string {
  return dustKeyScalar(hex) === null ? hex : bech32mEncode(prefix, hex);
}
