import type { ToxOptions } from "js-toxcore-c";
import { Session, type EventId, type GraphId, type ReadMark } from "js-toxcore-c/sync";

import type { Node } from "./node.ts";

/** Subset of the MMKV key-value API that `Store` actually uses. */
export interface Storage {
  set(key: string, value: string | number | ArrayBuffer): void;
  getString(key: string): string | undefined;
  getNumber(key: string): number | undefined;
  getBuffer(key: string): ArrayBuffer | undefined;
  remove(key: string): boolean;
  getAllKeys(): string[];
}

export type FileState =
  /** Incoming file offer waiting for the user to accept or decline it. */
  | "offered"
  | "going"
  /**
   * Transfer was interrupted (e.g. the friend disconnected) and will resume
   * once they reconnect.
   */
  | "paused"
  | "done"
  /** Transfer was cancelled or rejected and will not resume. */
  | "stopped";

/** Metadata and transfer progress for a file message. */
export interface FileInfo {
  readonly size: number;
  readonly state: FileState;
  /** Number of bytes transferred so far. */
  readonly done: number;
  readonly path?: string;
  /** Tox file ID (hex-encoded). We use this ID to resume transfers after a friend reconnects. */
  readonly id?: string;
}

export type CallOutcome = "answered" | "missed" | "declined";

/**
 * Summary of a finished call in a chat. Use the parent message's `outgoing`
 * flag to tell who initiated it.
 */
export interface CallNote {
  readonly video: boolean;
  readonly outcome: CallOutcome;
  /** Call duration in seconds. This is 0 if the call was not answered. */
  readonly seconds: number;
}

/**
 * Chat notification mute settings. Notifications are suppressed until `until`
 * (in ms since the epoch), or indefinitely if `until` is null. If `mentions`
 * is true, group messages mentioning us or sent privately to us will still
 * notify, but everything else stays silent.
 */
export interface Mute {
  readonly until: number | null;
  readonly mentions: boolean;
}

/** Return true if a mute is set and has not expired at timestamp `now` (in ms). */
export function muted(mute: Mute | null, now: number): boolean {
  return mute !== null && (mute.until === null || mute.until > now);
}

/** Quoted author and snippet of a message being replied to. */
export interface Reply {
  readonly name: string;
  readonly text: string;
}

/** Target peer for a private message in a group. */
export interface Recipient {
  /** Peer public key (hex-encoded). */
  readonly key: string;
  readonly name: string;
}

/** Unsent message draft saved for a chat. */
export interface Draft {
  readonly text: string;
  readonly reply?: Reply;
  /**
   * Target peer for a private group message. If omitted, the message will be
   * sent to the whole group.
   */
  readonly to?: Recipient;
}

/** A chat message stored in the local database. */
export interface Message {
  /** Message identifier (unique within the chat). */
  readonly id: string;
  /** Zero-based position of the message in the chat history. */
  readonly index: number;
  /** Send or receive timestamp (in ms since the epoch). */
  readonly time: number;
  readonly outgoing: boolean;
  /** True if this is an action message (sent with `/me`). */
  readonly action: boolean;
  readonly text: string;
  /**
   * True if the friend confirmed receipt or toxcore accepted the group message.
   * Incoming messages do not need receipts, so they are always marked as delivered.
   */
  readonly delivered: boolean;
  /** Display name of the sender (only set for group and conference messages). */
  readonly author?: string;
  /** Sender public key in hex (only set for group and conference messages). */
  readonly authorKey?: string;
  /** True if this is a private message inside a group. */
  readonly private?: boolean;
  /** Recipient of an outgoing private group message. */
  readonly to?: Recipient;
  /** True if the home device has forwarded this message for a linked profile. */
  readonly sent?: boolean;
  /** Error reason reported by the home device if sending failed on a linked profile. */
  readonly failed?: string;
  /** File transfer metadata. If set, `text` contains the filename. */
  readonly file?: FileInfo;
  readonly call?: CallNote;
  /**
   * Sync event ID on a home device (for messages sent by a linked device, this
   * is its `send` event ID).
   */
  readonly event?: string;
}

/** Per-profile network, background, and file transfer settings. */
export interface Settings {
  readonly udp: boolean;
  readonly ipv6: boolean;
  readonly localDiscovery: boolean;
  /** If true, keep the background service running while the app is closed. */
  readonly stayConnected: boolean;
  /** Maximum file size (in bytes) that we accept automatically (0 disables auto-accept). */
  readonly acceptFiles: number;
  readonly proxy: Proxy | null;
  /** Additional custom DHT bootstrap nodes to use alongside the built-in ones. */
  readonly nodes: readonly Node[];
}

/** Proxy configuration that we use to route all Tox network traffic. */
export interface Proxy {
  readonly type: "HTTP" | "SOCKS5";
  readonly host: string;
  readonly port: number;
}

export const defaultSettings: Settings = {
  udp: true,
  ipv6: true,
  localDiscovery: true,
  stayConnected: true,
  acceptFiles: 0,
  proxy: null,
  nodes: [],
};

/** Return true if changing from `a` to `b` requires recreating the Tox instance. */
export function networkChanged(a: Settings, b: Settings): boolean {
  return (
    a.udp !== b.udp ||
    a.ipv6 !== b.ipv6 ||
    a.localDiscovery !== b.localDiscovery ||
    JSON.stringify(a.proxy) !== JSON.stringify(b.proxy) ||
    JSON.stringify(a.nodes) !== JSON.stringify(b.nodes)
  );
}

/** Convert profile settings into a `ToxOptions` object for toxcore. */
export function toxOptions(settings: Settings): ToxOptions {
  return {
    udpEnabled: settings.udp,
    ipv6Enabled: settings.ipv6,
    localDiscoveryEnabled: settings.localDiscovery,
    proxyType: settings.proxy?.type,
    proxyHost: settings.proxy?.host,
    proxyPort: settings.proxy?.port,
  };
}

export interface Invite {
  /**
   * Chat type for the invite. Older stored invites don't have this field, and
   * we treat them as groups.
   */
  readonly kind?: "group" | "conference";
  /** Public key of the inviting friend (hex-encoded). */
  readonly friend: string;
  readonly groupName: string;
  /** Raw invite payload (hex-encoded). */
  readonly data: string;
  readonly time: number;
}

/** Schema version for stored sync events. */
const EVENTS_FORMAT = 1;

/** Storage key prefix used for sync events. */
const EVENT = "event.";

/** Storage key prefix used for read marks. */
const READ = "read.";

/** Persistent link metadata connecting a linked profile to its home device. */
export interface Link {
  /** Home account Tox address (hex-encoded). */
  readonly home: string;
  /**
   * Pairing code sent during initial setup. This will be cleared once the home
   * accepts the link.
   */
  readonly code: string | null;
  /**
   * Timestamp of when we linked this device (in ms since the epoch). Messages
   * before this time belong to other devices.
   */
  readonly since: number;
}

/** Incoming friend request that we have not answered yet. */
export interface Request {
  /** Sender public key (hex-encoded). */
  readonly publicKey: string;
  readonly message: string;
  readonly time: number;
}

/**
 * Persistent key-value storage for a profile and its chats. Each chat is
 * keyed by hex-encoded friend public key or group chat ID. Messages are
 * stored under individual keys so appending one only writes a single entry:
 *
 * - `profile`: raw Tox savedata.
 * - `requests`: pending friend requests (JSON).
 * - `invites`: pending group invites (JSON).
 * - `settings`: profile settings (JSON).
 * - `chat.KEY.count`: total number of messages in the chat.
 * - `chat.KEY.N`: message at index N (JSON).
 * - `chat.KEY.pending`: outgoing message indices still awaiting a receipt (JSON).
 * - `chat.KEY.files`: indices of active or paused file transfers (JSON).
 * - `chat.KEY.unread`: number of unread messages.
 * - `chat.KEY.nickname`: local nickname override for a friend, if set.
 * - `chat.KEY.draft`: unsent draft (JSON).
 * - `chat.KEY.mute`: notification mute settings (JSON).
 * - `chat.KEY.ignored`: public keys of ignored peers in a group (JSON).
 * - `chat.KEY.hideAfterZero`: `1` if text after NUL bytes should be hidden.
 * - `avatar.KEY`: SHA-256 hash of a friend's avatar (or our own under our public key).
 *
 * Linked profiles store account sync events instead of chat keys:
 *
 * - `link`: link metadata pointing to the home device (JSON).
 * - `event.ID`: raw sync event payload for `ID`.
 * - `events.format`: storage format version for sync events.
 * - `read.GRAPH`: read mark of a chat as `[rank, event]` (JSON).
 */
export class Store {
  readonly #storage: Storage;

  constructor(storage: Storage) {
    this.#storage = storage;
    // Older linked profiles used a different event ID format. Just drop local
    // events here so the home device can resend them.
    if (this.link !== undefined && storage.getNumber("events.format") !== EVENTS_FORMAT) {
      for (const key of storage.getAllKeys()) {
        if (key.startsWith(EVENT)) {
          storage.remove(key);
        }
      }
      storage.set("events.format", EVENTS_FORMAT);
    }
  }

  /**
   * Get the stored Tox savedata. This returns undefined before we save the
   * profile for the first time.
   */
  get profile(): Uint8Array | undefined {
    const buffer = this.#storage.getBuffer("profile");
    return buffer === undefined ? undefined : new Uint8Array(buffer);
  }

  saveProfile(savedata: Uint8Array): void {
    this.#storage.set("profile", savedata.slice().buffer);
  }

  get link(): Link | undefined {
    return this.#json("link");
  }

  saveLink(link: Link): void {
    this.#storage.set("link", JSON.stringify(link));
  }

  /** Get all stored sync events as `[id, bytes]` pairs. */
  events(): [EventId, Uint8Array][] {
    return this.#storage.getAllKeys().flatMap((key): [EventId, Uint8Array][] => {
      const buffer = key.startsWith(EVENT) ? this.#storage.getBuffer(key) : undefined;
      // Only `addEvent` writes these keys, so we know the suffix is a valid EventId.
      return buffer === undefined
        ? []
        : [[key.slice(EVENT.length) as EventId, new Uint8Array(buffer)]];
    });
  }

  /** Return true if we have any stored sync events (true for linked profiles and home devices). */
  hasEvents(): boolean {
    return this.#storage.getAllKeys().some((key) => key.startsWith(EVENT));
  }

  /** Get the local file path that we cached for a sync blob on a home device. */
  blobPath(blob: string): string | undefined {
    return this.#storage.getString(`blob.${blob}`);
  }

  setBlobPath(blob: string, path: string): void {
    this.#storage.set(`blob.${blob}`, path);
  }

  addEvent(id: EventId, bytes: Uint8Array): void {
    this.#storage.set(`${EVENT}${id}`, bytes.slice().buffer);
  }

  /** Get the read marks of all chats. */
  readMarks(): ReadMark[] {
    return this.#storage.getAllKeys().flatMap((key) => {
      const mark = key.startsWith(READ) ? this.#json<[number, EventId]>(key) : undefined;
      return mark === undefined
        ? []
        : [{ graph: key.slice(READ.length) as GraphId, rank: mark[0], event: mark[1] }];
    });
  }

  /** Store a read mark unless the chat already has a later one. */
  addReadMark(mark: ReadMark): void {
    const key = `${READ}${mark.graph}`;
    const old = this.#json<[number, EventId]>(key);
    const marks = new Map(old === undefined ? [] : [[mark.graph, old]]);
    if (Session.mergeRead([mark], marks).length > 0) {
      this.#storage.set(key, JSON.stringify([mark.rank, mark.event]));
    }
  }

  get settings(): Settings {
    return { ...defaultSettings, ...this.#json<Partial<Settings>>("settings") };
  }

  saveSettings(settings: Settings): void {
    this.#storage.set("settings", JSON.stringify(settings));
  }

  get invites(): Invite[] {
    return this.#json("invites") ?? [];
  }

  saveInvites(invites: readonly Invite[]): void {
    this.#storage.set("invites", JSON.stringify(invites));
  }

  get requests(): Request[] {
    return this.#json("requests") ?? [];
  }

  saveRequests(requests: readonly Request[]): void {
    this.#storage.set("requests", JSON.stringify(requests));
  }

  count(chat: string): number {
    return this.#storage.getNumber(`chat.${chat}.count`) ?? 0;
  }

  message(chat: string, index: number): Message | undefined {
    const message = this.#json<Omit<Message, "id">>(`chat.${chat}.${index}`);
    return message === undefined ? undefined : { ...message, id: String(index) };
  }

  /** Load up to `count` messages before index `end` (returned oldest first). */
  messages(chat: string, end: number, count: number): Message[] {
    const messages: Message[] = [];
    for (let index = Math.max(0, end - count); index < end; index++) {
      const message = this.message(chat, index);
      if (message !== undefined) {
        messages.push(message);
      }
    }
    return messages;
  }

  /**
   * Append a message to a chat. Outgoing text messages will be added to the
   * pending list until delivered, but file and call entries are not.
   */
  add(chat: string, message: Omit<Message, "index" | "id">): Message {
    const index = this.count(chat);
    const added = { ...message, index, id: String(index) };
    this.#put(chat, added);
    this.#storage.set(`chat.${chat}.count`, index + 1);
    if (!added.delivered && added.file === undefined && added.call === undefined) {
      this.#storage.set(
        `chat.${chat}.pending`,
        JSON.stringify([...this.pending(chat), added.index])
      );
    }
    return added;
  }

  /** Return indices of outgoing messages awaiting delivery confirmation (oldest first). */
  pending(chat: string): number[] {
    return this.#json(`chat.${chat}.pending`) ?? [];
  }

  /**
   * Mark a message as delivered and return the updated copy. This returns
   * undefined if it does not exist or is already delivered.
   */
  delivered(chat: string, index: number): Message | undefined {
    const message = this.message(chat, index);
    if (message === undefined || message.delivered) {
      return undefined;
    }
    const delivered = { ...message, delivered: true };
    this.#put(chat, delivered);
    this.#storage.set(
      `chat.${chat}.pending`,
      JSON.stringify(this.pending(chat).filter((i) => i !== index))
    );
    return delivered;
  }

  /** Attach a sync event ID to a stored message on a home device. */
  setMessageEvent(chat: string, index: number, event: EventId): Message | undefined {
    const message = this.message(chat, index);
    if (message === undefined) {
      return undefined;
    }
    const changed = { ...message, event };
    this.#put(chat, changed);
    return changed;
  }

  /**
   * Update the file transfer metadata on a message and return the updated copy.
   * This returns undefined if the message does not exist.
   */
  setFile(chat: string, index: number, file: FileInfo): Message | undefined {
    const message = this.message(chat, index);
    if (message === undefined) {
      return undefined;
    }
    const changed = { ...message, file };
    this.#put(chat, changed);
    return changed;
  }

  /** Return indices of file messages that are still active or paused (oldest first). */
  files(chat: string): number[] {
    return this.#json(`chat.${chat}.files`) ?? [];
  }

  setFiles(chat: string, files: readonly number[]): void {
    this.#storage.set(`chat.${chat}.files`, JSON.stringify(files));
  }

  draft(chat: string): Draft {
    return this.#json(`chat.${chat}.draft`) ?? { text: "" };
  }

  setDraft(chat: string, draft: Draft): void {
    if (draft.text === "" && draft.reply === undefined && draft.to === undefined) {
      this.#storage.remove(`chat.${chat}.draft`);
    } else {
      this.#storage.set(`chat.${chat}.draft`, JSON.stringify(draft));
    }
  }

  mute(chat: string): Mute | null {
    return this.#json(`chat.${chat}.mute`) ?? null;
  }

  setMute(chat: string, mute: Mute | null): void {
    if (mute === null) {
      this.#storage.remove(`chat.${chat}.mute`);
    } else {
      this.#storage.set(`chat.${chat}.mute`, JSON.stringify(mute));
    }
  }

  /** Get the hex-encoded public keys of peers that we ignore in a group. */
  ignored(chat: string): string[] {
    return this.#json(`chat.${chat}.ignored`) ?? [];
  }

  setIgnored(chat: string, keys: readonly string[]): void {
    this.#storage.set(`chat.${chat}.ignored`, JSON.stringify(keys));
  }

  /**
   * Get the stored avatar hash (hex-encoded) for a public key. It is undefined
   * if we don't have one.
   */
  avatar(key: string): string | undefined {
    return this.#storage.getString(`avatar.${key}`);
  }

  setAvatar(key: string, hash: string | undefined): void {
    if (hash === undefined) {
      this.#storage.remove(`avatar.${key}`);
    } else {
      this.#storage.set(`avatar.${key}`, hash);
    }
  }

  unread(chat: string): number {
    return this.#storage.getNumber(`chat.${chat}.unread`) ?? 0;
  }

  setUnread(chat: string, unread: number): void {
    this.#storage.set(`chat.${chat}.unread`, unread);
  }

  nickname(chat: string): string {
    return this.#storage.getString(`chat.${chat}.nickname`) ?? "";
  }

  setNickname(chat: string, nickname: string): void {
    if (nickname === "") {
      this.#storage.remove(`chat.${chat}.nickname`);
    } else {
      this.#storage.set(`chat.${chat}.nickname`, nickname);
    }
  }

  hideAfterZero(chat: string): boolean {
    return this.#storage.getNumber(`chat.${chat}.hideAfterZero`) === 1;
  }

  setHideAfterZero(chat: string, hide: boolean): void {
    if (hide) {
      this.#storage.set(`chat.${chat}.hideAfterZero`, 1);
    } else {
      this.#storage.remove(`chat.${chat}.hideAfterZero`);
    }
  }

  /** Delete all messages and stored metadata for a chat. */
  forget(chat: string): void {
    const count = this.count(chat);
    for (let index = 0; index < count; index++) {
      this.#storage.remove(`chat.${chat}.${index}`);
    }
    for (const key of [
      "count",
      "pending",
      "unread",
      "nickname",
      "files",
      "draft",
      "mute",
      "ignored",
      "hideAfterZero",
    ]) {
      this.#storage.remove(`chat.${chat}.${key}`);
    }
  }

  #put(chat: string, message: Message): void {
    const { id: _, ...kept } = message;
    this.#storage.set(`chat.${chat}.${message.index}`, JSON.stringify(kept));
  }

  #json<T>(key: string): T | undefined {
    const json = this.#storage.getString(key);
    return json === undefined ? undefined : (JSON.parse(json) as T);
  }
}
