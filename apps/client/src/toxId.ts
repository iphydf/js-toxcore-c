import { ADDRESS_SIZE } from "js-toxcore-c";

import { fromHex } from "./hex.ts";

/**
 * Parse a Tox ID in hex, with or without the `tox:` prefix of QR codes and
 * links. Returns `undefined` for anything else. Toxcore checks the checksum.
 */
export function parseToxId(text: string): Uint8Array | undefined {
  const hex = text.trim().replace(/^tox:/i, "");
  if (hex.length !== ADDRESS_SIZE * 2 || !/^[0-9A-Fa-f]*$/.test(hex)) {
    return undefined;
  }
  return fromHex(hex);
}

/** Build a Tox ID from a public key and nospam. */
export function toxAddress(publicKey: Uint8Array, nospam: number): Uint8Array {
  const address = new Uint8Array(ADDRESS_SIZE);
  address.set(publicKey);
  new DataView(address.buffer).setUint32(publicKey.length, nospam);
  // The checksum is the XOR of every 2 bytes before it.
  for (let i = 0; i < ADDRESS_SIZE - 2; i++) {
    address[ADDRESS_SIZE - 2 + (i % 2)]! ^= address[i]!;
  }
  return address;
}
