import {
  ConferenceSendMessageError,
  FriendSendMessageError,
  GROUP_MAX_MESSAGE_LENGTH,
  GroupSendMessageError,
  GroupSendPrivateMessageError,
  MAX_MESSAGE_LENGTH,
  type Conference,
  type Connection,
  type File,
  type Friend,
  type Group,
  type GroupPeer,
  type GroupRole,
} from "js-toxcore-c";

import { toHex } from "./hex.ts";
import {
  Observable,
  pageSize,
  preview,
  title,
  type Chat,
  type ChatState,
  type Contact,
  type GroupContact,
  type Peer,
  type Platform,
  type Summary,
} from "./model.ts";
import {
  muted,
  type CallNote,
  type Draft,
  type Message,
  type Mute,
  type Recipient,
  type Store,
} from "./store.ts";
import { decode, splitMessage } from "./text.ts";
import { Transfers, type Source } from "./transfers.ts";

/** Minimal chat identifier used by the home sync recorder. */
export interface ChatRef {
  readonly key: string;
  readonly chatKind: "friend" | "group" | "conference";
}

/** This records chat activity as sync events when running as a home. */
export interface Recorder {
  received(chat: ChatRef, message: Message): void;
  /** Record an outgoing message composed on this device (possibly split into multiple parts). */
  wrote(chat: ChatRef, parts: readonly Message[]): void;
  /** Record that toxcore accepted a message part for transmission. */
  accepted(chat: ChatRef, message: Message): void;
  delivered(chat: ChatRef, message: Message): void;
  called(chat: ChatRef, message: Message): void;
  /** Report a new or changed file message. */
  file(chat: ChatRef, message: Message): void;
}

/** Get the unread count, newest message, draft, and mute state for a chat. */
export function history(store: Store, key: string): Summary {
  const count = store.count(key);
  return {
    unread: store.unread(key),
    last: count === 0 ? undefined : store.message(key, count - 1),
    draft: store.draft(key),
    mute: store.mute(key),
  };
}

/** Parse a leading "/me " prefix into an action flag and message body. */
export function parseAction(text: string): { action: boolean; body: string } {
  const body = text.trim();
  return body.startsWith("/me ")
    ? { action: true, body: body.slice("/me ".length).trim() }
    : { action: false, body };
}

/** Base class for chat history and summary state. It lazily loads message pages from the store. */
export abstract class Conversation<S extends Summary> implements Chat, ChatRef {
  readonly key: string;
  protected readonly store: Store;
  protected readonly platform: Platform;
  protected readonly recorder: Recorder;
  readonly #changed: () => void;
  readonly #limit: number;
  #summary: S;
  /** Lazily loaded message list (initialised on first access). */
  #chat: Observable<ChatState> | undefined;
  #visible = false;

  /** `changed` is called when the summary changes. */
  constructor(
    key: string,
    store: Store,
    platform: Platform,
    limit: number,
    summary: S,
    recorder: Recorder,
    changed: () => void
  ) {
    this.key = key;
    this.store = store;
    this.platform = platform;
    this.recorder = recorder;
    this.#limit = limit;
    this.#changed = changed;
    this.#summary = summary;
  }

  get summary(): S {
    return this.#summary;
  }

  readonly subscribe = (listener: () => void): (() => void) => this.#loaded().subscribe(listener);

  readonly snapshot = (): ChatState => this.#loaded().snapshot();

  abstract readonly receipts: boolean;
  abstract readonly files: boolean;
  abstract readonly chatKind: ChatRef["chatKind"];

  get draft(): Draft {
    return this.#summary.draft;
  }

  setDraft(draft: Draft): void {
    this.store.setDraft(this.key, draft);
    this.update({ draft } as Partial<S>);
  }

  send(text: string, to?: Recipient): void {
    const { action, body } = parseAction(text);
    if (body === "") {
      return;
    }
    const parts = splitMessage(body, this.#limit).map((part) =>
      this.store.add(this.key, {
        time: Date.now(),
        outgoing: true,
        action,
        text: part,
        delivered: false,
        ...(to === undefined ? {} : { private: true, to }),
      })
    );
    for (const part of parts) {
      this.added(part);
    }
    this.recorder.wrote(this, parts);
    this.sendPending();
  }

  /** Queue an outgoing message authored by a linked device (`event` is its `send` event ID). */
  sendFor(text: string, action: boolean, event: string, to?: Recipient): void {
    for (const part of splitMessage(text, this.#limit)) {
      this.added(
        this.store.add(this.key, {
          time: Date.now(),
          outgoing: true,
          action,
          text: part,
          delivered: false,
          event,
          ...(to === undefined ? {} : { private: true, to }),
        })
      );
    }
    this.sendPending();
  }

  sendFiles(_files: readonly Source[]): void {}

  answer(_id: string, _accept: boolean): void {}

  cancel(_id: string): void {}

  open(): () => void {
    this.#visible = true;
    this.shown();
    return () => {
      this.#visible = false;
    };
  }

  /** If this chat is currently visible, mark all messages as read. */
  shown(): void {
    if (!this.#visible || !this.platform.visible) {
      return;
    }
    this.read();
  }

  /** Mark the chat read. */
  read(): void {
    this.platform.cancel(this.key);
    if (this.#summary.unread !== 0) {
      this.store.setUnread(this.key, 0);
      this.#patch({ unread: 0 });
    }
  }

  loadOlder(): void {
    const chat = this.#loaded();
    const { messages } = chat.snapshot();
    const end = messages[0]?.index ?? 0;
    const older = this.store.messages(this.key, end, pageSize);
    chat.set({ messages: [...older, ...messages], older: end - older.length > 0 });
  }

  setTyping(_typing: boolean): void {}

  setMute(mute: Mute | null): void {
    this.store.setMute(this.key, mute);
    this.update({ mute } as Partial<S>);
  }

  /** The name of the chat. */
  protected abstract get title(): string;

  update(change: Partial<S>): void {
    this.#summary = { ...this.#summary, ...change };
    this.#changed();
  }

  #patch(change: Partial<Summary>): void {
    this.#summary = { ...this.#summary, ...change };
    this.#changed();
  }

  /**
   * Persist and display an incoming message. This will trigger a notification
   * unless the chat is visible or muted (muted chats can still notify on
   * mentions).
   */
  protected incoming(message: Omit<Message, "index" | "id">, mentioned: boolean): Message {
    const stored = this.store.add(this.key, message);
    this.announce(stored, mentioned);
    return stored;
  }

  /** Display a stored incoming message. This updates unread counts and triggers notifications. */
  protected announce(message: Message, mentioned: boolean): void {
    const seen = this.#visible && this.platform.visible;
    const unread = seen ? 0 : this.#summary.unread + 1;
    this.store.setUnread(this.key, unread);
    this.#summary = { ...this.#summary, unread };
    const mute = this.#summary.mute;
    if (!seen && (!muted(mute, Date.now()) || (mute?.mentions === true && mentioned))) {
      const from =
        message.author === undefined
          ? ""
          : message.private === true
            ? `${message.author} (private): `
            : `${message.author}: `;
      const hide = "hideAfterZero" in this.#summary && this.#summary.hideAfterZero === true;
      this.platform.notify(this.key, this.title, from + preview(message, hide));
    }
    this.added(message);
  }

  /** Mark a message delivered. */
  protected delivered(index: number): Message | undefined {
    const message = this.store.delivered(this.key, index);
    if (message !== undefined) {
      this.changedMessage(message);
    }
    return message;
  }

  /**
   * Mark a message delivered immediately after sending. This is used for chats
   * that do not have read receipts.
   */
  protected took(index: number): void {
    const message = this.delivered(index);
    if (message !== undefined) {
      this.recorder.accepted(this, message);
    }
  }

  protected changedMessage(message: Message): void {
    if (this.#chat !== undefined) {
      const state = this.#chat.snapshot();
      this.#chat.set({
        ...state,
        messages: state.messages.map((m) => (m.index === message.index ? message : m)),
      });
    }
    if (this.#summary.last?.index === message.index) {
      this.#patch({ last: message });
    }
  }

  /** Flush pending outgoing messages until the send queue is full or empty. */
  protected abstract sendPending(): void;

  #loaded(): Observable<ChatState> {
    if (this.#chat === undefined) {
      const count = this.store.count(this.key);
      this.#chat = new Observable<ChatState>({
        messages: this.store.messages(this.key, count, pageSize),
        older: count > pageSize,
      });
    }
    return this.#chat;
  }

  protected added(message: Message): void {
    if (this.#chat !== undefined) {
      const state = this.#chat.snapshot();
      this.#chat.set({ ...state, messages: [...state.messages, message] });
    }
    this.#patch({ last: message });
  }
}

/** The contact and chat history of one friend. */
export class FriendConversation extends Conversation<Contact> {
  readonly receipts = true;
  readonly files = true;
  readonly chatKind = "friend";
  friend: Friend;
  /**
   * Pending toxcore message IDs awaiting read receipts (keyed by message
   * index). These are cleared on disconnect.
   */
  readonly #sending = new Map<number, number>();
  readonly #transfers: Transfers;

  constructor(
    friend: Friend,
    store: Store,
    platform: Platform,
    avatar: string | undefined,
    recorder: Recorder,
    changed: () => void
  ) {
    const key = toHex(friend.publicKey);
    super(
      key,
      store,
      platform,
      MAX_MESSAGE_LENGTH,
      {
        ...history(store, key),
        publicKey: key,
        name: decode(friend.name),
        nickname: store.nickname(key),
        statusMessage: decode(friend.statusMessage),
        status: "NONE",
        connection: "NONE",
        typing: false,
        avatar,
        hideAfterZero: store.hideAfterZero(key),
      },
      recorder,
      changed
    );
    this.friend = friend;
    this.#transfers = new Transfers(key, store, platform.files, `${platform.dir}/${key}`, (m) => {
      this.changedMessage(m);
      this.recorder.file(this, m);
    });
    this.#transfers.restarted();
  }

  protected get title(): string {
    return title(this.summary);
  }

  override setTyping(typing: boolean): void {
    if (this.summary.connection !== "NONE") {
      this.friend.setTyping(typing);
    }
  }

  override sendFiles(files: readonly Source[]): void {
    for (const source of files) {
      this.sendFileFor(source);
    }
  }

  /**
   * Queue an outgoing file transfer. On a home, `event` is the originating
   * device's file event ID.
   */
  sendFileFor(source: Source, event?: string): void {
    const online = this.summary.connection === "NONE" ? undefined : this.friend;
    const message = this.#transfers.send(online, source, event);
    this.added(message);
    this.recorder.file(this, message);
  }

  override answer(id: string, accept: boolean): void {
    this.#transfers.answer(Number(id), accept);
  }

  override cancel(id: string): void {
    this.#transfers.cancel(Number(id));
  }

  /** Pause active file transfers before we dispose the Tox instance. */
  stop(): void {
    this.#transfers.offline();
  }

  /** Use the new `Friend` handle after a Tox restart. */
  rebind(friend: Friend): void {
    this.friend = friend;
    this.connected("NONE");
  }

  connected(connection: Connection): void {
    const wasOnline = this.summary.connection !== "NONE";
    this.update(connection === "NONE" ? { connection, typing: false } : { connection });
    if (connection === "NONE") {
      // Unacknowledged messages and active file transfers are dropped on
      // disconnect, but we will retry them when the friend reconnects.
      this.#sending.clear();
      this.#transfers.offline();
    } else if (!wasOnline) {
      this.sendPending();
      this.#transfers.online(this.friend);
    }
  }

  received(text: string, action: boolean): void {
    this.update({ typing: false });
    const message = this.incoming(
      { time: Date.now(), outgoing: false, action, text, delivered: true },
      true
    );
    this.recorder.received(this, message);
  }

  fileOffered(file: File, size: number, name: string): void {
    const message = this.#transfers.offered(
      file,
      size,
      name,
      size <= this.store.settings.acceptFiles
    );
    if (message !== undefined) {
      this.announce(message, true);
      this.recorder.file(this, message);
    }
  }

  /** Append a call summary entry to the chat. If it was a missed incoming call, notify the user. */
  callEnded(incoming: boolean, call: CallNote): void {
    const message = {
      time: Date.now(),
      outgoing: !incoming,
      action: false,
      text: "",
      delivered: true,
      call,
    };
    let stored: Message;
    if (incoming && call.outcome === "missed") {
      stored = this.incoming(message, true);
    } else {
      stored = this.store.add(this.key, message);
      this.added(stored);
    }
    this.recorder.called(this, stored);
  }

  fileChunk(file: File, position: number, data: Uint8Array): void {
    this.#transfers.chunk(file, position, data);
  }

  fileChunkRequest(file: File, position: number, length: number): void {
    this.#transfers.chunkRequest(file, position, length);
  }

  fileControl(file: File, control: "RESUME" | "PAUSE" | "CANCEL"): void {
    this.#transfers.control(file, control);
  }

  receipt(id: number): void {
    for (const [index, sent] of this.#sending) {
      if (sent === id) {
        this.#sending.delete(index);
        const message = this.delivered(index);
        if (message !== undefined) {
          this.recorder.delivered(this, message);
        }
        break;
      }
    }
    // Try flushing again because earlier sends may have stopped on a full queue.
    this.sendPending();
  }

  protected sendPending(): void {
    if (this.summary.connection === "NONE") {
      return;
    }
    for (const index of this.store.pending(this.key)) {
      const message = this.store.message(this.key, index);
      if (message === undefined || this.#sending.has(index)) {
        continue;
      }
      try {
        this.#sending.set(
          index,
          this.friend.sendMessage(message.action ? "ACTION" : "NORMAL", message.text)
        );
        this.recorder.accepted(this, message);
      } catch (err) {
        // Either the friend disconnected or the send queue is full. We will retry
        // on the next connection event or read receipt.
        if (err instanceof FriendSendMessageError) {
          return;
        }
        throw err;
      }
    }
  }
}

const ROLE_NAMES: Record<GroupRole, Peer["role"]> = {
  FOUNDER: "founder",
  MODERATOR: "moderator",
  USER: "user",
  OBSERVER: "observer",
};

/** Return true if `text` mentions `name`. */
export function mentions(text: string, name: string): boolean {
  return name !== "" && text.toLowerCase().includes(name.toLowerCase());
}

export class GroupConversation extends Conversation<GroupContact> {
  readonly receipts = false;
  readonly files = false;
  readonly chatKind = "group";
  group: Group;
  readonly #peers = new Map<number, Peer>();

  constructor(
    group: Group,
    store: Store,
    platform: Platform,
    recorder: Recorder,
    changed: () => void
  ) {
    const key = toHex(group.chatId);
    super(
      key,
      store,
      platform,
      GROUP_MAX_MESSAGE_LENGTH,
      {
        ...history(store, key),
        chatId: key,
        kind: "group",
        name: decode(group.name),
        topic: decode(group.topic),
        joined: false,
        peers: [],
        selfName: "",
        selfRole: "user",
        privacy: "public",
        topicLock: false,
        password: "",
        peerLimit: 0,
      },
      recorder,
      changed
    );
    this.group = group;
  }

  protected get title(): string {
    return this.summary.name || "Group";
  }

  /** Use the new `Group` handle after a Tox restart. */
  rebind(group: Group): void {
    this.group = group;
    this.#peers.clear();
    this.update({ joined: false, peers: [] });
  }

  joined(): void {
    const group = this.group;
    this.update({
      name: decode(group.name),
      topic: decode(group.topic),
      joined: true,
      selfName: decode(group.selfName),
      selfRole: ROLE_NAMES[group.selfRole],
      privacy: group.privacyState === "PRIVATE" ? "private" : "public",
      topicLock: group.topicLock === "ENABLED",
      password: decode(group.password),
      peerLimit: group.peerLimit,
    });
    this.sendPending();
  }

  /** Update the group settings after a change. */
  settingsChanged(): void {
    if (this.summary.joined) {
      this.joined();
    }
  }

  peerJoined(peer: GroupPeer): void {
    this.#peers.set(peer.number, {
      number: peer.number,
      publicKey: toHex(peer.publicKey),
      name: decode(peer.name),
      status: peer.status,
      role: ROLE_NAMES[peer.role],
      ignored: false,
    });
    this.update({ peers: [...this.#peers.values()] });
    this.sendPending();
  }

  /** Update a peer still in the group. */
  peerChanged(number: number, change: Partial<Peer>): void {
    const peer = this.#peers.get(number);
    if (peer !== undefined) {
      this.#peers.set(number, { ...peer, ...change });
      this.update({ peers: [...this.#peers.values()] });
    }
  }

  /** Update all roles after a moderation event. */
  rolesChanged(): void {
    for (const [number, peer] of this.#peers) {
      try {
        this.#peers.set(number, { ...peer, role: ROLE_NAMES[this.group.peer(number).role] });
      } catch {
        // The peer left.
      }
    }
    this.update({ peers: [...this.#peers.values()], selfRole: ROLE_NAMES[this.group.selfRole] });
  }

  peerLeft(number: number): void {
    this.#peers.delete(number);
    this.update({ peers: [...this.#peers.values()] });
  }

  /** @throws {GroupSelfNameSetError} */
  setSelfName(name: string): void {
    this.group.selfSetName(name);
    this.update({ selfName: name });
  }

  received(peer: GroupPeer, text: string, action: boolean, isPrivate: boolean): void {
    const author = decode(peer.name);
    const message = this.incoming(
      {
        time: Date.now(),
        outgoing: false,
        action,
        text,
        delivered: true,
        author,
        authorKey: toHex(peer.publicKey),
        ...(isPrivate ? { private: true } : {}),
      },
      isPrivate || mentions(text, this.summary.selfName)
    );
    this.recorder.received(this, message);
  }

  /** Find a peer by public key. */
  peer(key: string): GroupPeer | undefined {
    for (const peer of this.#peers.values()) {
      if (peer.publicKey === key) {
        return this.group.peer(peer.number);
      }
    }
    return undefined;
  }

  protected sendPending(): void {
    // We cannot send group messages until we are joined and at least one peer is connected.
    if (!this.summary.joined || this.summary.peers.length === 0) {
      return;
    }
    for (const index of this.store.pending(this.key)) {
      const message = this.store.message(this.key, index);
      if (message === undefined) {
        continue;
      }
      const kind = message.action ? "ACTION" : "NORMAL";
      try {
        if (message.to !== undefined) {
          const peer = this.peer(message.to.key);
          if (peer === undefined) {
            // The recipient left. It will be sent when they rejoin.
            continue;
          }
          peer.sendPrivateMessage(kind, message.text);
        } else {
          // Groups have no read receipts.
          this.group.sendMessage(kind, message.text);
        }
      } catch (err) {
        if (err instanceof GroupSendMessageError || err instanceof GroupSendPrivateMessageError) {
          return;
        }
        throw err;
      }
      this.took(index);
    }
  }
}

/** Legacy unmoderated Tox conference conversation. */
export class ConferenceConversation extends Conversation<GroupContact> {
  readonly receipts = false;
  readonly files = false;
  readonly chatKind = "conference";
  conference: Conference;
  #connected = false;

  constructor(
    conference: Conference,
    store: Store,
    platform: Platform,
    recorder: Recorder,
    changed: () => void
  ) {
    const key = toHex(conference.id);
    super(
      key,
      store,
      platform,
      MAX_MESSAGE_LENGTH,
      {
        ...history(store, key),
        chatId: key,
        kind: "conference",
        name: decode(conference.title),
        topic: "",
        joined: false,
        peers: [],
        selfName: "",
        selfRole: "user",
        privacy: "private",
        topicLock: false,
        password: "",
        peerLimit: 0,
      },
      recorder,
      changed
    );
    this.conference = conference;
  }

  protected get title(): string {
    return this.summary.name || "Conference";
  }

  rebind(conference: Conference): void {
    this.conference = conference;
    this.#connected = false;
    this.update({ joined: false, peers: [] });
  }

  connected(): void {
    this.#connected = true;
    this.peersChanged();
  }

  titleChanged(): void {
    this.update({ name: decode(this.conference.title) });
  }

  peersChanged(): void {
    const peers: Peer[] = [];
    let selfName = this.summary.selfName;
    try {
      for (let number = 0; number < this.conference.peerCount; ++number) {
        const peer = this.conference.peer(number);
        if (peer.isOurs) {
          selfName = decode(peer.name);
          continue;
        }
        peers.push({
          number: peer.number,
          publicKey: toHex(peer.publicKey),
          name: decode(peer.name),
          status: "NONE",
          role: "user",
          ignored: false,
        });
      }
    } catch {
      // The peer list changed meanwhile. Another event will follow.
    }
    this.update({ peers, selfName, joined: this.#connected || peers.length > 0 });
    this.sendPending();
  }

  received(name: string, key: string, text: string, action: boolean): void {
    const message = this.incoming(
      {
        time: Date.now(),
        outgoing: false,
        action,
        text,
        delivered: true,
        author: name,
        authorKey: key,
      },
      mentions(text, this.summary.selfName)
    );
    this.recorder.received(this, message);
  }

  protected sendPending(): void {
    if (this.summary.peers.length === 0) {
      return;
    }
    for (const index of this.store.pending(this.key)) {
      const message = this.store.message(this.key, index);
      if (message === undefined) {
        continue;
      }
      try {
        this.conference.sendMessage(message.action ? "ACTION" : "NORMAL", message.text);
      } catch (err) {
        if (err instanceof ConferenceSendMessageError) {
          return;
        }
        throw err;
      }
      this.took(index);
    }
  }
}
