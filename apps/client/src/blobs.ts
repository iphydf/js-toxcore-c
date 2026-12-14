import {
  FileControlError,
  FileSendChunkError,
  FileSendError,
  type File,
  type Friend,
} from "js-toxcore-c";
import { BlobHasher, bytesOf, Frame, type BlobId } from "js-toxcore-c/sync";

import { toHex } from "./hex.ts";
import type { Files } from "./transfers.ts";

/** This Tox file kind is used to carry blob transfers. */
export const BLOB_KIND = Frame.PACKET_ID;

/** Get the local path for a blob stored in `dir`. */
export function blobPath(dir: string, blob: BlobId): string {
  return `${dir}/${blob}`;
}

/** Buffer size (64 KiB) we use when hashing or copying files. */
const PART = 1 << 16;

/** Compute the blob ID and size of a file. */
export function hashFile(files: Files, uri: string): { blob: BlobId; size: number } {
  const hasher = new BlobHasher();
  const handle = files.openRead(uri);
  let size = 0;
  try {
    for (;;) {
      const part = files.read(handle, size, PART);
      if (part.length === 0) {
        break;
      }
      hasher.update(part);
      size += part.length;
    }
  } finally {
    files.close(handle);
  }
  return { blob: hasher.digest(), size };
}

/** Copy a file to a path. */
export function copyFile(files: Files, from: string, to: string): void {
  const source = files.openRead(from);
  const target = files.openWrite(to);
  try {
    for (let at = 0; ;) {
      const part = files.read(source, at, PART);
      if (part.length === 0) {
        break;
      }
      files.write(target, at, part);
      at += part.length;
    }
  } finally {
    files.close(source);
    files.close(target);
  }
}

interface Fetch {
  readonly blob: BlobId;
  readonly size: number;
  readonly handle: number;
  done: number;
}

/**
 * Blob transfers between a device and its home. Blobs use a custom Tox file
 * kind (`BLOB_KIND`) with the blob ID as the file ID. We only accept blobs
 * that we requested, and we verify the SHA-256 hash before storing them in
 * `dir`. Because the home is the only friend on this Tox instance, the file
 * number alone can identify active transfers.
 */
export class Blobs {
  readonly #files: Files;
  readonly #dir: string;
  /** Blobs we have requested but not yet received. */
  readonly #wanted = new Set<BlobId>();
  readonly #fetching = new Map<number, Fetch>();
  readonly #serving = new Map<number, number>();

  constructor(files: Files, dir: string) {
    this.#files = files;
    this.#dir = dir;
  }

  /** Get the local path for `blob`. This file will exist on disk once we finish fetching it. */
  path(blob: BlobId): string {
    return blobPath(this.#dir, blob);
  }

  here(blob: BlobId): boolean {
    return this.#files.sizeOf(this.path(blob)) >= 0;
  }

  /** Record a pending request for `blob`. If we have it or requested it, return false. */
  want(blob: BlobId): boolean {
    if (this.here(blob) || this.#wanted.has(blob)) {
      return false;
    }
    this.#wanted.add(blob);
    return true;
  }

  /** Drop a pending request that the home could not serve. We can retry it later. */
  notThere(blob: BlobId): void {
    this.#wanted.delete(blob);
  }

  /**
   * Get the byte count received so far for `blob` (0 if queued, or null if we
   * are not fetching it).
   */
  progress(blob: BlobId): number | null {
    for (const fetch of this.#fetching.values()) {
      if (fetch.blob === blob) {
        return fetch.done;
      }
    }
    return this.#wanted.has(blob) ? 0 : null;
  }

  /** Store a local file in the blob cache so we can serve it later. */
  keep(uri: string): { blob: BlobId; size: number } {
    const kept = hashFile(this.#files, uri);
    if (!this.here(kept.blob)) {
      const part = `${this.path(kept.blob)}.part`;
      copyFile(this.#files, uri, part);
      this.#files.rename(part, this.path(kept.blob));
    }
    return kept;
  }

  /**
   * Accept an incoming file offer if it is a blob we requested. This returns
   * false for other file kinds.
   */
  offered(file: File, kind: number, size: number): boolean {
    if (kind !== BLOB_KIND) {
      return false;
    }
    let blob: BlobId;
    try {
      blob = toHex(file.fileId).toLowerCase() as BlobId;
    } catch {
      // We can ignore this because the home cancelled the offer or disconnected.
      return true;
    }
    if (!this.#wanted.has(blob) || this.here(blob) || size < 0) {
      this.#control(file, "CANCEL");
      return true;
    }
    const part = `${this.path(blob)}.part`;
    this.#files.remove(part);
    this.#fetching.set(file.number, { blob, size, handle: this.#files.openWrite(part), done: 0 });
    if (!this.#control(file, "RESUME")) {
      this.#drop(file.number);
    }
    return true;
  }

  isChunk(file: File): boolean {
    return this.#fetching.has(file.number);
  }

  /**
   * Write a received blob chunk. On the final (empty) chunk, we verify the
   * hash and return the result.
   */
  chunk(file: File, position: number, data: Uint8Array): { blob: BlobId; ok: boolean } | null {
    const fetch = this.#fetching.get(file.number);
    if (fetch === undefined) {
      return null;
    }
    if (data.length > 0) {
      this.#files.write(fetch.handle, position, data);
      fetch.done = Math.max(fetch.done, position + data.length);
      return null;
    }
    this.#fetching.delete(file.number);
    this.#files.close(fetch.handle);
    this.#wanted.delete(fetch.blob);
    const part = `${this.path(fetch.blob)}.part`;
    // Only keep the blob if both its size and hash match the expected values.
    // Otherwise, we remove the partial file and treat the blob as missing.
    const ok = fetch.done === fetch.size && hashFile(this.#files, part).blob === fetch.blob;
    if (ok) {
      this.#files.rename(part, this.path(fetch.blob));
    } else {
      this.#files.remove(part);
    }
    return { blob: fetch.blob, ok };
  }

  /** Clean up a cancelled transfer. If it was an incoming fetch, return its blob ID. */
  cancelled(file: File): BlobId | null {
    const serving = this.#serving.get(file.number);
    if (serving !== undefined) {
      this.#serving.delete(file.number);
      this.#files.close(serving);
    }
    const fetch = this.#fetching.get(file.number);
    if (fetch === undefined) {
      return null;
    }
    this.#drop(file.number);
    this.#wanted.delete(fetch.blob);
    return fetch.blob;
  }

  isServing(file: File): boolean {
    return this.#serving.has(file.number);
  }

  /**
   * Send a locally stored blob to a friend (using the blob cache path by
   * default). This returns false if we do not have the file or toxcore
   * rejects the transfer.
   */
  serve(friend: Friend, blob: BlobId, path = this.path(blob)): boolean {
    const size = this.#files.sizeOf(path);
    if (size < 0) {
      return false;
    }
    try {
      const file = friend.fileSend(BLOB_KIND, BigInt(size), bytesOf(blob), blob);
      this.#serving.set(file.number, this.#files.openRead(path));
      return true;
    } catch (e) {
      if (e instanceof FileSendError) {
        return false;
      }
      throw e;
    }
  }

  /** Serve a requested chunk for an outgoing blob transfer. */
  request(file: File, position: number, length: number): void {
    const handle = this.#serving.get(file.number);
    if (handle === undefined) {
      return;
    }
    if (length === 0) {
      this.#serving.delete(file.number);
      this.#files.close(handle);
      return;
    }
    try {
      file.sendChunk(BigInt(position), this.#files.read(handle, position, length));
    } catch (e) {
      // Ignore transient send errors; this chunk will be requested again.
      if (!(e instanceof FileSendChunkError)) {
        throw e;
      }
    }
  }

  /**
   * Abort all active transfers when the home disconnects. We will re-request
   * pending blobs on reconnect.
   */
  stop(): void {
    for (const number of [...this.#fetching.keys()]) {
      this.#drop(number);
    }
    for (const handle of this.#serving.values()) {
      this.#files.close(handle);
    }
    this.#serving.clear();
    this.#wanted.clear();
  }

  #drop(number: number): void {
    const fetch = this.#fetching.get(number);
    if (fetch !== undefined) {
      this.#fetching.delete(number);
      this.#files.close(fetch.handle);
      this.#files.remove(`${this.path(fetch.blob)}.part`);
    }
  }

  #control(file: File, control: "RESUME" | "CANCEL"): boolean {
    try {
      file.control(control);
      return true;
    } catch (e) {
      if (e instanceof FileControlError) {
        return false;
      }
      throw e;
    }
  }
}
