import { checkSignature, deserializeAddress } from "@meshsdk/core";

// CIP-30 signData is a COSE_Sign1 plus the COSE_Key. Mesh's checkSignature is
// the same check a wallet's signature takes: the key must be the address's
// payment key, and the payload must be the bytes that were signed.

export type Cip30Signature = { signature: string; key: string };

export function paymentKeyHash(address: string): string {
  const hash = deserializeAddress(address).pubKeyHash;
  if (!hash || !/^[0-9a-f]{56}$/.test(hash)) throw new Error("The address has no payment key");
  return hash;
}

export async function verifySignData(address: string, payloadHex: string, signed: Cip30Signature): Promise<boolean> {
  if (!/^[0-9a-f]*$/i.test(payloadHex) || payloadHex.length % 2 !== 0) return false;
  try {
    return await checkSignature(payloadHex, signed, address);
  } catch {
    return false;
  }
}
