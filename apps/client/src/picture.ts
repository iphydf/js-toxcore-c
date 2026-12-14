import { ImageFactory } from "nitro-ui-renderer/hybrids";

import { device } from "./device.ts";

/**
 * Candidate square sizes (in pixels). We try these in order until the PNG fits
 * under `MAX_AVATAR`.
 */
const AVATAR_PIXELS = [128, 96, 64];
const MAX_AVATAR = 64 * 1024;

function readAll(uri: string, size: number): ArrayBuffer {
  const handle = device.openRead(uri);
  try {
    return device.read(handle, 0, size);
  } finally {
    device.close(handle);
  }
}

/**
 * Prompt the user to pick an image, centre-crop it to a square, and encode
 * it as a PNG avatar. It returns null if the user cancels or we cannot
 * decode the file.
 */
export async function pickAvatar(): Promise<Uint8Array | null> {
  const [picked] = await device.pickFiles();
  if (picked === undefined) {
    return null;
  }
  let image;
  try {
    image = await ImageFactory.loadFromEncodedImageDataAsync(readAll(picked.uri, picked.size));
  } catch {
    return null;
  }
  const side = Math.min(image.width, image.height);
  const x = Math.floor((image.width - side) / 2);
  const y = Math.floor((image.height - side) / 2);
  const square = image.crop(x, y, x + side, y + side);
  for (const pixels of AVATAR_PIXELS) {
    const png = new Uint8Array(square.resize(pixels, pixels).toEncodedImageData("png").buffer);
    if (png.length <= MAX_AVATAR) {
      return png;
    }
  }
  return null;
}
