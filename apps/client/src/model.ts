import type { Connection, Tox, ToxOptions, UserStatus } from "js-toxcore-c";
import type { DeviceInfo, HeldAccount } from "js-toxcore-c/sync";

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

/** The unread count, newest message, draft and mute of a chat. */
export interface Summary {
  readonly unread: number;
  /** The newest message of the chat. */
  readonly last: Message | undefined;
  readonly draft: Draft;
  readonly mute: Mute | null;
}

/** A friend in the contact list. Every change makes a new object. */
export interface Contact extends Summary {
  /** The public key in hex. */
  readonly publicKey: string;
  readonly name: string;
  /** A local name for the friend. Empty to use the friend's own name. */
  readonly nickname: string;
  readonly statusMessage: string;
  readonly status: UserStatus;
  readonly connection: Connection;
  readonly typing: boolean;
  /** The path of the avatar image. */
  readonly avatar: string | undefined;
  /** Display the byte length of text after a zero byte. */
  readonly hideAfterZero: boolean;
}

export type Role = "founder" | "moderator" | "user" | "observer";

/** A group or conference in the chat list. Every change makes a new object. */
export interface GroupContact extends Summary {
  /** The chat ID in hex. */
  readonly chatId: string;
  readonly kind: "group" | "conference";
  readonly name: string;
  readonly topic: string;
  /** Whether we're in the group. A new Tox joins its groups again. */
  readonly joined: boolean;
  /** Other peers sorted oldest first. */
  readonly peers: readonly Peer[];
  readonly selfName: string;
  readonly selfRole: Role;
  /** Public groups can be joined by chat ID. Others by invite only. */
  readonly privacy: "public" | "private";
  /** Only moderators can change the topic. */
  readonly topicLock: boolean;
  /** "" for none. */
  readonly password: string;
  /** The maximum number of peers. 0 means no limit. */
  readonly peerLimit: number;
}

/** Another peer in a group. */
export interface Peer {
  /** The peer ID, which toxcore reuses after the peer leaves. */
  readonly number: number;
  /** The public key in hex. */
  readonly publicKey: string;
  readonly name: string;
  readonly status: UserStatus;
  readonly role: Role;
  /** We don't see their messages. */
  readonly ignored: boolean;
}

/**
 * Get the name to show for a contact. Contacts without a name show the start
 * of the public key.
 */
export function title(contact: Contact): string {
  return contact.nickname || contact.name || `${contact.publicKey.slice(0, 12)}…`;
}

/** Get the name to show for a group. */
export function groupTitle(group: GroupContact): string {
  return group.name || (group.kind === "conference" ? "Conference" : "Group");
}

/** Format a call length in seconds as 0:42, 3:21 or 1:02:03. */
export function duration(seconds: number): string {
  const two = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return seconds >= 3600
    ? `${Math.floor(seconds / 3600)}:${two((seconds / 60) % 60)}:${two(seconds % 60)}`
    : `${Math.floor(seconds / 60)}:${two(seconds % 60)}`;
}

/** Get the text for a call in a chat, e.g. "Call, 3:21" or "Missed call". */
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

/** Get a one-line preview of a message. */
export function preview(message: Message, hideAfterZero = false): string {
  if (message.file !== undefined) {
    return `📎 ${message.text}`;
  }
  if (message.call !== undefined) {
    return `${message.call.video ? "📹" : "📞"} ${callText(message)}`;
  }
  return previewText(message.text, message.action, hideAfterZero);
}

/** Get the text of a message as one line, without quoted lines. A location shows as "Location". */
export function previewText(text: string, action: boolean, hideAfterZero = false): string {
  if (location(text) !== null) {
    return "📍 Location";
  }
  const shown = shownText(unquoted(text), hideAfterZero);
  return action ? `* ${shown}` : shown;
}

/** The kind of the mute setting in synced settings. */
export const MUTE_KIND = 0;

/** The state of a session for the UI. Every change makes a new object. */
export interface SessionState {
  /** The Tox ID in hex. */
  readonly address: string;
  readonly name: string;
  readonly statusMessage: string;
  readonly status: UserStatus;
  readonly connection: Connection;
  readonly avatar: string | undefined;
  readonly settings: Settings;
  /** Sorted by last message time, then by title. */
  readonly contacts: readonly Contact[];
  /** Sorted by last message time, then by name. */
  readonly groups: readonly GroupContact[];
  readonly requests: readonly Request[];
  readonly invites: readonly Invite[];
  /** Null for local profiles. */
  readonly linked: Linked | null;
  /** Null for profiles that aren't the home of linked devices. */
  readonly home: HomeState | null;
  readonly call: CallState | null;
}

/** A local profile as the home of linked devices. */
export interface HomeState {
  /** The linked devices. This one comes first. */
  readonly devices: readonly Device[];
  /** Pairing link until a device pairs. */
  readonly pairing: string | null;
}

/** The link to the home, and whether the home syncs with us now. */
export interface Linked extends Link {
  /** Whether the home is online and syncing with us. */
  readonly connected: boolean;
  /** The devices of the account. The home comes first. */
  readonly devices: readonly Device[];
}

/** A device of the account of a linked profile. */
export interface Device {
  /** The public key in hex. */
  readonly key: string;
  readonly name: string;
  /** This one. */
  readonly self: boolean;
  /** Whether this is the home. */
  readonly home: boolean;
  /** Whether it's online, if we know. */
  readonly online: boolean | null;
  /** The description that the device gave, if any. */
  readonly info: DeviceInfo | null;
  /** When it was last online, in ms since the epoch, if we know. */
  readonly lastOnline: number | null;
}

/** The messages of a chat on screen. */
export interface ChatState {
  /** The loaded messages from oldest to newest. */
  readonly messages: readonly Message[];
  /** Whether there are older ones. */
  readonly older: boolean;
}

/** The interface of a chat for the UI. */
export interface Chat {
  readonly subscribe: (listener: () => void) => () => void;
  readonly snapshot: () => ChatState;
  /** Whether delivery is confirmed. Only friends confirm messages. */
  readonly receipts: boolean;
  /** Whether files can go to this chat. */
  readonly files: boolean;
  readonly draft: Draft;
  setDraft(draft: Draft): void;
  /**
   * Send a message, in parts if it's too long for one. With "/me " in front,
   * it's an action. With `to`, it goes only to that peer of a group. Messages
   * wait until they can go.
   */
  send(text: string, to?: Recipient): void;
  sendFiles(files: readonly Source[]): void;
  /** Accept or decline the file of a message. */
  answer(id: string, accept: boolean): void;
  /** Stop the file of a message. */
  cancel(id: string): void;
  /**
   * Mark the chat as visible, which marks its messages as read. The returned
   * function marks it as hidden again.
   */
  open(): () => void;
  loadOlder(): void;
  setTyping(typing: boolean): void;
}

/** The name of this client in the account's device list. */
export const APP = "JS Tox";

/** Get the description of this device for the account. */
export function deviceInfo(platform: Platform): DeviceInfo {
  return {
    app: APP,
    host: platform.deviceName,
    os: platform.osName,
    accounts: platform.holdings.list(),
  };
}

/** Check that two accounts that a client holds are the same. */
export function sameHeld(a: HeldAccount, b: HeldAccount): boolean {
  return a.account === b.account && a.name === b.name && a.home === b.home;
}

/** Check that a device said it is `info`. */
export function says(said: DeviceInfo | undefined, info: DeviceInfo): boolean {
  return (
    said?.app === info.app &&
    said.host === info.host &&
    said.os === info.os &&
    said.accounts.length === info.accounts.length &&
    said.accounts.every((a, i) => sameHeld(a, info.accounts[i]!))
  );
}

/** The accounts that the app holds. Every profile tells its devices about all of them. */
export interface Holdings {
  /** Get the accounts, one per profile. */
  list(): HeldAccount[];
  /** Say which account this profile holds. */
  hold(account: HeldAccount): void;
  /** Call `listener` when the accounts change. Get a function that stops it. */
  subscribe(listener: () => void): () => void;
}

/** Notifications, files and call media of the phone. */
export interface Platform {
  /** Whether the app is on screen. */
  readonly visible: boolean;
  /** The device name from the phone settings. */
  readonly deviceName: string;
  /** The name and version of the system, like "Android 16". */
  readonly osName: string;
  readonly holdings: Holdings;
  readonly files: Files;
  /** The directory for files of this profile. */
  readonly dir: string;
  readonly media: CallMedia;
  /** Ring over the lock screen. The same tag replaces it. */
  ring(tag: string, title: string, video: boolean): void;
  setStayConnected(stayConnected: boolean): void;
  /** Show a notification. The same tag replaces it. */
  notify(tag: string, title: string, text: string): void;
  cancel(tag: string): void;
  /** Write a line to the log. */
  log(message: string): void;
  /** Get secure random bytes. */
  random(length: number): Uint8Array;
}

/** A profile running on Tox, for the UI. */
export interface Session {
  readonly subscribe: (listener: () => void) => () => void;
  readonly snapshot: () => SessionState;
  /** The chat with a friend, by public key in hex. */
  chat(publicKey: string): Chat | undefined;
  /** The chat of a group or conference, by chat ID in hex. */
  groupChat(chatId: string): Chat | undefined;
  /** Save the settings, and reconnect if the network ones changed. */
  setSettings(settings: Settings): void;
  /** Call when the app comes on screen, to mark the chat there read. */
  onScreen(): void;
  /** @throws {SetInfoError} */
  setName(name: string): void;
  /** @throws {SetInfoError} */
  setStatusMessage(statusMessage: string): void;
  setStatus(status: UserStatus): void;
  /** Get the Tox savedata of a profile on this device, or null for a linked one. */
  savedata(): Uint8Array | null;
  /** Set the avatar from PNG bytes or pass null to clear. */
  setAvatar(png: Uint8Array | null): void;
  /**
   * Send a friend request.
   *
   * @throws {FriendAddError}
   */
  addFriend(address: Uint8Array, message: string): void;
  /** Accept a friend request. */
  accept(publicKey: string): void;
  /** Forget a friend request. */
  decline(publicKey: string): void;
  setNickname(publicKey: string, nickname: string): void;
  /** Store this toggle locally on the current device. */
  setHideAfterZero(publicKey: string, hide: boolean): void;
  /** Mute a chat or pass null to unmute. */
  setMute(key: string, mute: Mute | null): void;
  /** Delete a friend and the chat history. */
  remove(publicKey: string): void;
  /**
   * Make a link for adding a device to this profile, which becomes the home
   * of its linked devices.
   */
  addDevice(): void;
  /** Unlink a device of the account, by public key in hex. */
  removeDevice(key: string): void;
  /**
   * Join the group or conference of an invite, under our name.
   *
   * @throws {GroupInviteAcceptError | ConferenceJoinError}
   */
  join(invite: Invite, password?: string): void;
  /** Forget a group invite. */
  declineInvite(invite: Invite): void;
  /**
   * Start a group, or a conference for friends whose apps have no groups.
   *
   * @throws {GroupNewError | ConferenceNewError}
   */
  createGroup(kind: "group" | "conference", name: string, privacy: "public" | "private"): void;
  /**
   * Join a public group by its chat ID in hex.
   *
   * @throws {GroupJoinError}
   */
  joinGroup(chatId: string, password: string): void;
  /** @throws {GroupInviteFriendError | ConferenceInviteError} */
  invite(chatId: string, friend: string): void;
  /** @throws {GroupSelfNameSetError} */
  setGroupName(chatId: string, name: string): void;
  /** Set the topic of a group or the title of a conference. */
  setTopic(chatId: string, topic: string): void;
  setTopicLock(chatId: string, locked: boolean): void;
  setPrivacy(chatId: string, privacy: "public" | "private"): void;
  setPassword(chatId: string, password: string): void;
  setPeerLimit(chatId: string, limit: number): void;
  setRole(chatId: string, peer: string, role: Role): void;
  kick(chatId: string, peer: string): void;
  /** Hide or show the messages of a peer. Only this device ignores them. */
  setIgnored(chatId: string, peer: string, ignored: boolean): void;
  /** Leave a group and delete its chat history. */
  leave(chatId: string): void;
  /** Call a friend. */
  placeCall(publicKey: string, video: boolean): void;
  /** Answer the call that rings. */
  answerCall(video: boolean): void;
  /** End or decline the call. */
  hangUp(): void;
  setMicrophone(on: boolean): void;
  setCamera(on: boolean): void;
  switchCamera(): void;
  [Symbol.dispose](): void;
}

/** The way sessions reach the Tox network. */
export interface Network {
  open(options: ToxOptions): Tox;
  /** Bootstrap from the custom nodes and the built-in ones. */
  bootstrap(tox: Tox, nodes: readonly Node[]): void;
}

/** The tag of the notification of a ringing call. */
export const CALL_TAG = "call";

/** The number of messages in a page of chat history. */
export const pageSize = 50;

/** A value for useSyncExternalStore. */
export class Observable<T> {
  #value: T;
  readonly #listeners = new Set<() => void>();

  constructor(value: T) {
    this.#value = value;
  }

  /** The current value. It stays the same object until something changes. */
  readonly snapshot = (): T => this.#value;

  /** Add a listener for changes. Call the returned function to remove it. */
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
