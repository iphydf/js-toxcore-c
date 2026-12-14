import {
  FileControlError,
  FileKind,
  FileSendChunkError,
  FileSendError,
  type File,
  type Friend,
} from "js-toxcore-c";
import { sha256 } from "js-toxcore-c/sync";

import { fromHex, toHex } from "./hex.ts";
import type { Store } from "./store.ts";
import type { Files } from "./transfers.ts";

/** Maximum avatar size (64 KiB, matching other Tox clients). */
const MAX_AVATAR = 64 * 1024;

/** State of an incoming avatar transfer from a friend. */
interface Fetch {
  readonly key: string;
  readonly hash: string;
  readonly size: number;
  readonly handle: number;
  done: number;
}

/**
 * Avatar transfers for a profile and its friends. An avatar uses a Tox
 * `AVATAR` file transfer with the SHA-256 hash of the image as its file ID.
 * We send our avatar when a friend connects, but we only accept a friend's
 * avatar if we don't already have that hash. File names include a hash prefix
 * (16 hex chars) so that a new avatar will always have a different path.
 */
export class Avatars {
  readonly #store: Store;
  readonly #files: Files;
  readonly #dir: string;
  /** We call this when a friend's avatar changes. */
  readonly #changed: (key: string) => void;
  readonly #fetching = new Map<string, Fetch>();
  readonly #serving = new Map<string, { readonly key: string; readonly handle: number }>();

  constructor(store: Store, files: Files, dir: string, changed: (key: string) => void) {
    this.#store = store;
    this.#files = files;
    this.#dir = dir;
    this.#changed = changed;
  }

  /** Get the local file path of an avatar (undefined if none is stored). */
  path(key: string): string | undefined {
    const hash = this.#store.avatar(key);
    return hash === undefined ? undefined : this.#pathOf(key, hash);
  }

  /** Set or clear our own avatar (pass null to remove it). `key` is our public key. */
  setOwn(key: string, png: Uint8Array | null, friends: readonly Friend[]): void {
    const old = this.path(key);
    if (png === null) {
      this.#store.setAvatar(key, undefined);
    } else {
      const hash = toHex(sha256(png));
      const handle = this.#files.openWrite(this.#pathOf(key, hash));
      this.#files.write(handle, 0, png);
      this.#files.close(handle);
      this.#store.setAvatar(key, hash);
    }
    if (old !== undefined && old !== this.path(key)) {
      this.#files.remove(old);
    }
    for (const friend of friends) {
      this.send(key, friend);
    }
  }

  /** Send our current avatar to a friend (or a zero-length transfer if we don't have one). */
  send(key: string, friend: Friend): void {
    const hash = this.#store.avatar(key);
    const path = hash === undefined ? undefined : this.#pathOf(key, hash);
    const size = path === undefined ? 0 : this.#files.sizeOf(path);
    let file: File;
    try {
      file = friend.fileSend(
        FileKind.AVATAR,
        BigInt(Math.max(size, 0)),
        hash === undefined ? undefined : fromHex(hash),
        "avatar.png"
      );
    } catch (e) {
      if (e instanceof FileSendError) {
        return;
      }
      throw e;
    }
    if (path !== undefined && size > 0) {
      this.#serving.set(`${toHex(friend.publicKey)}/${file.number}`, {
        key,
        handle: this.#files.openRead(path),
      });
    }
  }

  /** Handle an avatar offer from a friend. If `size` is 0, we remove the stored avatar. */
  offered(file: File, size: number): void {
    const key = toHex(file.friend.publicKey);
    if (size === 0) {
      this.#control(file, "CANCEL");
      const old = this.path(key);
      if (old !== undefined) {
        this.#files.remove(old);
        this.#store.setAvatar(key, undefined);
        this.#changed(key);
      }
      return;
    }
    const hash = toHex(file.fileId);
    if (size > MAX_AVATAR || hash === this.#store.avatar(key)) {
      this.#control(file, "CANCEL");
      return;
    }
    const part = `${this.#pathOf(key, hash)}.part`;
    this.#files.remove(part);
    this.#fetching.set(fetchKey(file), {
      key,
      hash,
      size,
      handle: this.#files.openWrite(part),
      done: 0,
    });
    this.#control(file, "RESUME");
  }

  /** Check whether `file` is an avatar transfer we own (incoming or outgoing). */
  owns(file: File): boolean {
    return this.#fetching.has(fetchKey(file)) || this.#serving.has(fetchKey(file));
  }

  chunk(file: File, position: number, data: Uint8Array): void {
    const fetch = this.#fetching.get(fetchKey(file));
    if (fetch === undefined) {
      return;
    }
    if (data.length > 0) {
      this.#files.write(fetch.handle, position, data);
      fetch.done = Math.max(fetch.done, position + data.length);
      return;
    }
    this.#fetching.delete(fetchKey(file));
    this.#files.close(fetch.handle);
    const part = `${this.#pathOf(fetch.key, fetch.hash)}.part`;
    if (fetch.done !== fetch.size) {
      this.#files.remove(part);
      return;
    }
    const old = this.path(fetch.key);
    this.#files.rename(part, this.#pathOf(fetch.key, fetch.hash));
    this.#store.setAvatar(fetch.key, fetch.hash);
    if (old !== undefined && old !== this.path(fetch.key)) {
      this.#files.remove(old);
    }
    this.#changed(fetch.key);
  }

  chunkRequest(file: File, position: number, length: number): void {
    const serving = this.#serving.get(fetchKey(file));
    if (serving === undefined) {
      return;
    }
    if (length === 0) {
      this.#serving.delete(fetchKey(file));
      this.#files.close(serving.handle);
      return;
    }
    try {
      file.sendChunk(BigInt(position), this.#files.read(serving.handle, position, length));
    } catch (e) {
      if (!(e instanceof FileSendChunkError)) {
        throw e;
      }
    }
  }

  /** Abort a cancelled avatar transfer, or all avatar transfers for a friend who disconnected. */
  stop(friendKey: string, file?: File): void {
    for (const [k, fetch] of this.#fetching) {
      if (k.startsWith(`${friendKey}/`) && (file === undefined || k === fetchKey(file))) {
        this.#fetching.delete(k);
        this.#files.close(fetch.handle);
        this.#files.remove(`${this.#pathOf(fetch.key, fetch.hash)}.part`);
      }
    }
    for (const [k, serving] of this.#serving) {
      if (k.startsWith(`${friendKey}/`) && (file === undefined || k === fetchKey(file))) {
        this.#serving.delete(k);
        this.#files.close(serving.handle);
      }
    }
  }

  #pathOf(key: string, hash: string): string {
    return `${this.#dir}/${key}-${hash.slice(0, 16)}.png`;
  }

  #control(file: File, control: "RESUME" | "CANCEL"): void {
    try {
      file.control(control);
    } catch (e) {
      if (!(e instanceof FileControlError)) {
        throw e;
      }
    }
  }
}

function fetchKey(file: File): string {
  return `${toHex(file.friend.publicKey)}/${file.number}`;
}
