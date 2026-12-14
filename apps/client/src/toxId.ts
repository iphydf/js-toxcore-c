import { ADDRESS_SIZE } from "js-toxcore-c";

import { fromHex } from "./hex.ts";

/**
 * Parse a hex Tox ID (with an optional `tox:` URI prefix). This returns
 * `undefined` if the format or length is invalid; we leave checksum
 * validation to toxcore.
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
  // Compute the 2-byte checksum by XORing all preceding 2-byte pairs.
  for (let i = 0; i < ADDRESS_SIZE - 2; i++) {
    address[ADDRESS_SIZE - 2 + (i % 2)]! ^= address[i]!;
  }
  return address;
}
