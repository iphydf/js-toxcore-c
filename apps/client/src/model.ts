import type { Connection, Tox, ToxOptions, UserStatus } from "js-toxcore-c";
import type { Content, DeviceInfo, HeldAccount } from "js-toxcore-c/sync";

import type { CallMedia, CallState } from "./calls.ts";
import type { Node } from "./node.ts";
import type { Draft, Invite, Link, Message, Mute, Recipient, Request, Settings } from "./store.ts";
import { location, shownText, unquoted } from "./text.ts";
import type { Files, Source } from "./transfers.ts";

export type {
  Draft,
  FileInfo,
  Invite,
  Link,
  Message,
  Mute,
  Recipient,
  Reply,
  Request,
  Settings,
} from "./store.ts";
export type { Files, Source } from "./transfers.ts";
export type { CallMedia, CallPhase, CallState, Frame } from "./calls.ts";

/** Summary metadata for a chat (unread count, latest message, draft, and mute state). */
export interface Summary {
  readonly unread: number;
  /**
   * Most recent message in the chat. This is undefined if the chat does not
   * have any messages yet.
   */
  readonly last: Message | undefined;
  readonly draft: Draft;
  readonly mute: Mute | null;
}

/**
 * Immutable snapshot of a friend in the contact list. A new object will be
 * created on every update.
 */
export interface Contact extends Summary {
  /** Friend public key (hex-encoded). */
  readonly publicKey: string;
  readonly name: string;
  /** Local alias for the friend. If empty, we will use the friend's own name instead. */
  readonly nickname: string;
  readonly statusMessage: string;
  readonly status: UserStatus;
  readonly connection: Connection;
  readonly typing: boolean;
  /**
   * Path to the cached avatar image on disk. This is undefined if we don't
   * have an avatar for this friend.
   */
  readonly avatar: string | undefined;
  /**
   * If true, text after the first NUL byte will be replaced with its byte
   * length (e.g. `\0[12 bytes]`), but the raw message is still stored.
   */
  readonly hideAfterZero: boolean;
}

export type Role = "founder" | "moderator" | "user" | "observer";

/**
 * Immutable snapshot of a group or conference in the chat list. A new object
 * will be created on every update.
 */
export interface GroupContact extends Summary {
  /** Group chat ID or conference ID (hex-encoded). */
  readonly chatId: string;
  readonly kind: "group" | "conference";
  readonly name: string;
  readonly topic: string;
  /**
   * True if we are currently connected to the group. This will be false after
   * recreating the Tox instance until we rejoin.
   */
  readonly joined: boolean;
  /** Other peers in the group (sorted oldest first). */
  readonly peers: readonly Peer[];
  readonly selfName: string;
  readonly selfRole: Role;
  /** Public groups can be joined by chat ID, but private groups require an invite. */
  readonly privacy: "public" | "private";
  /** If true, only moderators and the founder can change the topic. */
  readonly topicLock: boolean;
  /**
   * Password required to join the group. This is an empty string if the group
   * does not have a password.
   */
  readonly password: string;
  /** Maximum number of peers allowed in the group (0 means no limit). */
  readonly peerLimit: number;
}

/** Another peer in a group or conference. */
export interface Peer {
  /**
   * Peer number assigned by toxcore. This is unique while the peer is in the
   * group, but can be reused after they leave.
   */
  readonly number: number;
  /** Peer public key (hex-encoded). */
  readonly publicKey: string;
  readonly name: string;
  readonly status: UserStatus;
  readonly role: Role;
  /** If true, we ignore messages from this peer and don't show them locally. */
  readonly ignored: boolean;
}

/**
 * Return the display name for a contact. If neither a nickname nor a name is
 * set, we fall back to the first 12 hex characters of the public key.
 */
export function title(contact: Contact): string {
  return contact.nickname || contact.name || `${contact.publicKey.slice(0, 12)}…`;
}

/** Return the display name for a group or conference (defaulting to "Group" or "Conference"). */
export function groupTitle(group: GroupContact): string {
  return group.name || (group.kind === "conference" ? "Conference" : "Group");
}

/** Format a call duration (in seconds) as `m:ss` or `h:mm:ss` (e.g. `3:21` or `1:02:03`). */
export function duration(seconds: number): string {
  const two = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return seconds >= 3600
    ? `${Math.floor(seconds / 3600)}:${two((seconds / 60) % 60)}:${two(seconds % 60)}`
    : `${Math.floor(seconds / 60)}:${two(seconds % 60)}`;
}

/** Format the chat summary text for a call message (e.g. "Call, 3:21" or "Missed call"). */
export function callText(message: Message): string {
  const call = message.call;
  if (call === undefined) {
    return message.text;
  }
  const what = call.video ? "Video call" : "Call";
  switch (call.outcome) {
    case "answered":
      return `${what}, ${duration(call.seconds)}`;
    case "missed":
      return message.outgoing ? `${what}, not answered` : `Missed ${what.toLowerCase()}`;
    case "declined":
      return message.outgoing ? `${what}, declined` : `Declined ${what.toLowerCase()}`;
  }
}

/** Return a single-line preview of a message for chat lists and notifications. */
export function preview(message: Message, hideAfterZero = false): string {
  if (message.file !== undefined) {
    return `📎 ${message.text}`;
  }
  if (message.call !== undefined) {
    return `${message.call.video ? "📹" : "📞"} ${callText(message)}`;
  }
  return previewText(message.text, message.action, hideAfterZero);
}

/**
 * Format message text as a single-line preview without quoted lines. Locations
 * will be shown as "Location".
 */
export function previewText(text: string, action: boolean, hideAfterZero = false): string {
  if (location(text) !== null) {
    return "📍 Location";
  }
  const shown = shownText(unquoted(text), hideAfterZero);
  return action ? `* ${shown}` : shown;
}

/** Setting kind identifier used for chat mute state in synced settings. */
export const MUTE_KIND = 0;

/** Event content representing an incoming message or file. */
export type Theirs = Extract<Content, { type: "received" | "receivedPrivately" | "file" }>;

/** Return true if an event represents an incoming message or file. */
export function theirs(c: Content): c is Theirs {
  return (
    c.type === "received" || c.type === "receivedPrivately" || (c.type === "file" && c.incoming)
  );
}

/**
 * Immutable session state exposed to the UI. A new object will be created
 * whenever anything changes.
 */
export interface SessionState {
  /** Our own Tox ID (hex-encoded, including nospam and checksum). */
  readonly address: string;
  readonly name: string;
  readonly statusMessage: string;
  readonly status: UserStatus;
  readonly connection: Connection;
  readonly avatar: string | undefined;
  readonly settings: Settings;
  /** Friends sorted by latest message timestamp, then by display title. */
  readonly contacts: readonly Contact[];
  /** Groups and conferences sorted by latest message timestamp, then by name. */
  readonly groups: readonly GroupContact[];
  readonly requests: readonly Request[];
  readonly invites: readonly Invite[];
  /** Linked account state. This is null for local profiles. */
  readonly linked: Linked | null;
  /** Home device state. This is null if the profile does not have any linked devices. */
  readonly home: HomeState | null;
  readonly call: CallState | null;
}

/** State for a local profile acting as the home device for linked devices. */
export interface HomeState {
  /** Devices belonging to this account. The current device is always first. */
  readonly devices: readonly Device[];
  /**
   * Active pairing link, or null if we are not pairing a device. It will be
   * cleared once a device pairs.
   */
  readonly pairing: string | null;
}

/** Sync state for a linked profile connected to its home device. */
export interface Linked extends Link {
  /** True if the home device is online and actively syncing with us. */
  readonly connected: boolean;
  /** Known devices on this account. The home device is always listed first. */
  readonly devices: readonly Device[];
}

/** A device registered under a synced account. */
export interface Device {
  /** Device public key (hex-encoded). */
  readonly key: string;
  readonly name: string;
  /** True if this entry represents the current device. */
  readonly self: boolean;
  /** True if this device is the home device for the account. */
  readonly home: boolean;
  /** Online status of the device, or null if we do not know. */
  readonly online: boolean | null;
  /**
   * Metadata that the device reported (app, host, OS, and accounts). This is
   * null if we have not received it yet.
   */
  readonly info: DeviceInfo | null;
  /**
   * Timestamp of when the device was last seen online (in ms since the epoch).
   * This is null if we don't know.
   */
  readonly lastOnline: number | null;
}

/** Loaded message window for a chat. */
export interface ChatState {
  /** Currently loaded messages (ordered oldest to newest). */
  readonly messages: readonly Message[];
  /** True if there are older messages that we haven't loaded yet. */
  readonly older: boolean;
}

/** UI interface for interacting with a single chat (friend, group, or conference). */
export interface Chat {
  readonly subscribe: (listener: () => void) => () => void;
  readonly snapshot: () => ChatState;
  /** True if this chat supports delivery receipts (only friend chats do). */
  readonly receipts: boolean;
  /** True if we can send and receive files in this chat (for now, only friend chats support it). */
  readonly files: boolean;
  readonly draft: Draft;
  setDraft(draft: Draft): void;
  /**
   * Send a text message. If it is too long for a single packet, it will be
   * split into multiple parts. Messages starting with `/me ` are sent as
   * actions, and `to` restricts delivery to a single peer in a group. If the
   * chat is offline, the message will be queued until it can be sent.
   */
  send(text: string, to?: Recipient): void;
  sendFiles(files: readonly Source[]): void;
  /** Accept or decline an incoming file transfer for the given message ID. */
  answer(id: string, accept: boolean): void;
  /** Cancel an active or paused file transfer for the given message ID. */
  cancel(id: string): void;
  /**
   * Mark the chat as visible and clear its unread count. It returns a function
   * that marks the chat as hidden again.
   */
  open(): () => void;
  loadOlder(): void;
  setTyping(typing: boolean): void;
}

/** Client name advertised in the synced device list. */
export const APP = "JS Tox";

/** Get the `DeviceInfo` payload that describes this device for account sync. */
export function deviceInfo(platform: Platform): DeviceInfo {
  return {
    app: APP,
    host: platform.deviceName,
    os: platform.osName,
    accounts: platform.holdings.list(),
  };
}

/** Return true if two `HeldAccount` entries describe the same account. */
export function sameHeld(a: HeldAccount, b: HeldAccount): boolean {
  return a.account === b.account && a.name === b.name && a.home === b.home;
}

/** Return true if a device's reported `DeviceInfo` matches `info`. */
export function says(said: DeviceInfo | undefined, info: DeviceInfo): boolean {
  return (
    said?.app === info.app &&
    said.host === info.host &&
    said.os === info.os &&
    said.accounts.length === info.accounts.length &&
    said.accounts.every((a, i) => sameHeld(a, info.accounts[i]!))
  );
}

/**
 * Registry of accounts active in this app. Every profile advertises the full
 * list to its linked devices.
 */
export interface Holdings {
  /** Get all accounts that are currently registered (one per profile). */
  list(): HeldAccount[];
  /** Register or update the account owned by a profile. */
  hold(account: HeldAccount): void;
  /** Subscribe to changes in the account list. It returns a function that removes the listener. */
  subscribe(listener: () => void): () => void;
}

/** Platform services provided by the host OS (notifications, files, media, and logging). */
export interface Platform {
  /** True if the app is currently in the foreground. */
  readonly visible: boolean;
  /** User-visible device name from system settings. */
  readonly deviceName: string;
  /** OS name and version (e.g. "Android 16"). */
  readonly osName: string;
  readonly holdings: Holdings;
  readonly files: Files;
  /** Base directory where we store files for this profile (avatars, blobs, and downloads). */
  readonly dir: string;
  readonly media: CallMedia;
  /**
   * Show an incoming call notification over the lock screen. If we reuse the
   * same tag, it will replace the previous one.
   */
  ring(tag: string, title: string, video: boolean): void;
  setStayConnected(stayConnected: boolean): void;
  /**
   * Show a notification. If we reuse the same tag, it will replace any
   * existing notification that uses it.
   */
  notify(tag: string, title: string, text: string): void;
  cancel(tag: string): void;
  /** Write a line to the platform log (just for diagnostics and debugging). */
  log(message: string): void;
  /** Get `length` cryptographically secure random bytes. */
  random(length: number): Uint8Array;
}

/** Active Tox profile interface used by the UI. */
export interface Session {
  readonly subscribe: (listener: () => void) => () => void;
  readonly snapshot: () => SessionState;
  /**
   * Get the friend chat for a hex-encoded public key, or undefined if we don't
   * have that friend.
   */
  chat(publicKey: string): Chat | undefined;
  /** Get the group or conference chat for a hex-encoded chat ID. */
  groupChat(chatId: string): Chat | undefined;
  /**
   * Save the updated settings. If any network options changed, this will
   * recreate the Tox instance and reconnect.
   */
  setSettings(settings: Settings): void;
  /**
   * Notify the session that the app returned to the foreground so the visible
   * chat can be marked as read.
   */
  onScreen(): void;
  /** @throws {SetInfoError} */
  setName(name: string): void;
  /** @throws {SetInfoError} */
  setStatusMessage(statusMessage: string): void;
  setStatus(status: UserStatus): void;
  /**
   * Export the raw Tox savedata for a local profile. Linked profiles do not
   * have a local Tox save, so this returns null for them.
   */
  savedata(): Uint8Array | null;
  /** Update our avatar from PNG bytes, or pass null to clear it. */
  setAvatar(png: Uint8Array | null): void;
  /**
   * Send a friend request to the given Tox address.
   *
   * @throws {FriendAddError}
   */
  addFriend(address: Uint8Array, message: string): void;
  /** Accept a pending friend request by hex-encoded public key. */
  accept(publicKey: string): void;
  /** Decline and remove a pending friend request. */
  decline(publicKey: string): void;
  setNickname(publicKey: string, nickname: string): void;
  /**
   * Toggle hiding text after NUL bytes for a friend. This is stored locally
   * for now, but is not synced to other devices.
   */
  setHideAfterZero(publicKey: string, hide: boolean): void;
  /** Set the mute configuration for a chat, or pass null to unmute it. */
  setMute(key: string, mute: Mute | null): void;
  /** Remove a friend and delete the local chat history that we stored for them. */
  remove(publicKey: string): void;
  /**
   * Generate a pairing link to add another device. If this profile is not yet
   * a home device, this will initialise it as one.
   */
  addDevice(): void;
  /** Unlink a device from the account by its hex-encoded public key. */
  removeDevice(key: string): void;
  /**
   * Accept a group or conference invite using our current profile name.
   *
   * @throws {GroupInviteAcceptError | ConferenceJoinError}
   */
  join(invite: Invite, password?: string): void;
  /** Decline and remove a pending group or conference invite. */
  declineInvite(invite: Invite): void;
  /**
   * Create a new group, or a legacy conference for compatibility with clients
   * that do not support groups.
   *
   * @throws {GroupNewError | ConferenceNewError}
   */
  createGroup(kind: "group" | "conference", name: string, privacy: "public" | "private"): void;
  /**
   * Join a public group by its hex-encoded chat ID.
   *
   * @throws {GroupJoinError}
   */
  joinGroup(chatId: string, password: string): void;
  /** @throws {GroupInviteFriendError | ConferenceInviteError} */
  invite(chatId: string, friend: string): void;
  /** @throws {GroupSelfNameSetError} */
  setGroupName(chatId: string, name: string): void;
  /** Set the topic of a group (or the title for a conference). */
  setTopic(chatId: string, topic: string): void;
  setTopicLock(chatId: string, locked: boolean): void;
  setPrivacy(chatId: string, privacy: "public" | "private"): void;
  setPassword(chatId: string, password: string): void;
  setPeerLimit(chatId: string, limit: number): void;
  setRole(chatId: string, peer: string, role: Role): void;
  kick(chatId: string, peer: string): void;
  /**
   * Ignore or unignore a peer in a group. This only takes effect locally and
   * is not synced to other devices.
   */
  setIgnored(chatId: string, peer: string, ignored: boolean): void;
  /** Leave a group or conference and delete its local chat history. */
  leave(chatId: string): void;
  /** Start an audio or video call with a friend. */
  placeCall(publicKey: string, video: boolean): void;
  /** Answer the incoming call that is currently ringing. */
  answerCall(video: boolean): void;
  /** End the active call or decline an incoming one. */
  hangUp(): void;
  setMicrophone(on: boolean): void;
  setCamera(on: boolean): void;
  switchCamera(): void;
  [Symbol.dispose](): void;
}

/** Interface that sessions use to create and bootstrap Tox instances. */
export interface Network {
  open(options: ToxOptions): Tox;
  /** Bootstrap the Tox instance using both custom and built-in DHT nodes. */
  bootstrap(tox: Tox, nodes: readonly Node[]): void;
}

/** Notification tag used for incoming call alerts. */
export const CALL_TAG = "call";

/** Number of messages loaded per page of chat history. */
export const pageSize = 50;

/**
 * Simple observable value container for React's `useSyncExternalStore`. Just
 * notifies subscribers whenever `set` is called.
 */
export class Observable<T> {
  #value: T;
  readonly #listeners = new Set<() => void>();

  constructor(value: T) {
    this.#value = value;
  }

  /** Get the current value. It stays the same reference until `set` is called. */
  readonly snapshot = (): T => this.#value;

  /**
   * Register a listener that is called on changes. It returns a function to
   * remove the listener.
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  set(value: T): void {
    this.#value = value;
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

export function compareLast(a: Summary, b: Summary): number {
  return (b.last?.time ?? -1) - (a.last?.time ?? -1);
}
