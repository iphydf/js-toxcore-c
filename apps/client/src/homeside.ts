import type { UserStatus } from "js-toxcore-c";
import {
  accountGraph,
  chatGraph,
  EventStore,
  Facts,
  friendGraph,
  hex,
  Kept,
  MsgPack,
  publicKey,
  scopeKey,
  Session,
  type BlobId,
  type CallAction,
  type ChatId,
  type Content,
  type DeviceInfo,
  type Event,
  type EventId,
  type GraphId,
  type PublicKey,
  type Subject,
  type Value,
} from "js-toxcore-c/sync";

import { hashFile } from "./blobs.ts";
import type { ChatRef } from "./conversations.ts";
import { fromHex } from "./hex.ts";
import { Home, type Taken } from "./home.ts";
import {
  MUTE_KIND,
  type Device,
  type GroupContact,
  type HomeState,
  says,
  theirs,
  type Role,
  type SessionState,
} from "./model.ts";
import type { Invite, Message, Mute, Recipient, Store } from "./store.ts";
import { decode } from "./text.ts";
import type { Files, Source } from "./transfers.ts";

const STATUSES = { NONE: "online", AWAY: "away", BUSY: "busy" } as const;
const TOX_STATUSES = { online: "NONE", away: "AWAY", busy: "BUSY" } as const;
const CONNECTIONS = { NONE: "none", TCP: "tcp", UDP: "udp" } as const;

/** Host callbacks used by `HomeSide` to query and mutate the local profile. */
export interface HomeHost {
  snapshot(): SessionState;
  /** Log an internal error message. This is used for developer diagnostics. */
  log(message: string): void;
  /**
   * Last-online timestamp (in ms since the epoch) for a friend or device. This
   * is null if never seen.
   */
  lastOnline(key: string): number | null;
  /**
   * Send a message authored by a linked device to a chat. If split into
   * multiple parts, each part is tagged with `intent`.
   */
  sendFor(chat: ChatRef, text: string, action: boolean, intent: EventId, to?: Recipient): void;
  /** Clear the local unread count for a chat once a linked device reads it. */
  markRead(key: string): void;
  setName(name: string): void;
  setStatusMessage(statusMessage: string): void;
  setStatus(status: UserStatus): void;
  accept(key: string): void;
  decline(key: string): void;
  remove(key: string): void;
  setMute(key: string, mute: Mute | null): void;
  /**
   * Add a friend. If `nospam` is known, a friend request will be sent;
   * otherwise the friend is added without a request.
   */
  befriend(pk: Uint8Array, nospam: number | null, message: string | null): void;
  /**
   * Create a new group or conference. This returns the hex chat ID on success
   * (or null on failure).
   */
  createChat(
    kind: "group" | "conference",
    name: string,
    privacy: "public" | "private"
  ): string | null;
  /** Join a public group. This returns the hex chat ID on success (or null on failure). */
  joinChat(chatId: string, password: string): string | null;
  /** Accept a chat invite. This returns the hex chat ID on success (or null on failure). */
  joinInvite(invite: Invite, password: string): string | null;
  declineInvite(invite: Invite): void;
  invite(chatId: string, friend: string): void;
  setTopic(chatId: string, topic: string): void;
  setTopicLock(chatId: string, locked: boolean): void;
  setPrivacy(chatId: string, privacy: "public" | "private"): void;
  setPassword(chatId: string, password: string): void;
  setPeerLimit(chatId: string, limit: number): void;
  setGroupName(chatId: string, name: string): void;
  setRole(chatId: string, peer: string, role: Role): void;
  kick(chatId: string, peer: string): void;
  leave(chatId: string): void;
  /** Get our own public key in the given group (in hex). Returns undefined if unavailable. */
  selfKey(chatId: string): string | undefined;
  /** Remove the Tox friend entry for a deleted device. */
  forgetDevice(key: string): void;
  /** Send lossless sync packets to a device in order. */
  sendTo(key: string, packets: readonly Uint8Array[]): void;
  /**
   * Notify the host that the linked device list or state may have changed. This
   * is used to refresh the UI.
   */
  changed(): void;
  /** Get the local file path of a blob fetched by a device. Returns undefined if not cached yet. */
  fetched(blob: BlobId): string | undefined;
  /**
   * Prepare to receive a device blob transfer. This returns false if the blob
   * is available or currently being fetched.
   */
  fetch(device: string, blob: BlobId): boolean;
  /** Start sending a blob file to a device. This returns false if toxcore rejected the transfer. */
  serve(device: string, blob: BlobId, path: string): boolean;
  /**
   * Get the local file path for an avatar matching the given blob ID (or
   * undefined if unavailable).
   */
  avatarPath(blob: BlobId): string | undefined;
  /** Forward a linked-device file to a friend (tagging the transfer with `intent`). */
  sendFileFor(key: string, source: Source, intent: EventId): void;
  /** Accept or cancel an incoming friend file transfer. */
  answerFile(key: string, index: number, accept: boolean): void;
  setAvatar(png: Uint8Array | null): void;
  /** Bridge a linked device to a friend call, or hang up if requested. */
  callFor(device: string, friend: string, action: CallAction): void;
}

/** Pending file or avatar operation waiting for a device blob transfer. */
type Fetch =
  | {
      readonly type: "file";
      readonly device: PublicKey;
      readonly intent: EventId;
      readonly key: string;
      readonly name: string;
      readonly size: number;
    }
  | { readonly type: "avatar"; readonly device: PublicKey };

/**
 * Local profile adapter that acts as the home for linked devices. It writes
 * account and chat activity into the sync event log and executes linked device
 * events.
 */
export class HomeSide {
  readonly home: Home;
  readonly #store: Store;
  readonly #host: HomeHost;
  readonly #files: Files;
  readonly #name: string;
  readonly #info: () => DeviceInfo;
  /** Public keys of currently online linked devices. */
  readonly #online = new Set<PublicKey>();
  /**
   * Status markers written to the log (stored as `"<type> <id>"`, e.g.
   * `"sent <intent>"`). These prevent duplicate markers.
   */
  readonly #marks = new Set<string>();
  /** Highest-ranked incoming event per chat graph (used for read markers). */
  readonly #latest = new Map<GraphId, readonly [number, EventId]>();
  /**
   * Device messages targeting chats that are not currently joined in Tox. They
   * will be sent once the chat becomes available.
   */
  readonly #waiting = new Map<GraphId, EventId[]>();
  /** Pending file forwards and avatar updates waiting for their blob transfers to finish. */
  readonly #fetches = new Map<BlobId, Fetch[]>();
  #pairing: string | null = null;
  #dirty = false;
  #stopped = false;

  /**
   * `name` is how this home device appears in the device list (e.g. "Pixel 9 (JS Tox)"),
   * and `info` supplies the current device metadata.
   */
  constructor(
    account: Uint8Array,
    store: Store,
    host: HomeHost,
    files: Files,
    name: string,
    info: () => DeviceInfo
  ) {
    this.#store = store;
    this.#host = host;
    this.#files = files;
    this.#name = name;
    this.#info = info;
    const events = new EventStore();
    for (const [id, bytes] of store.events()) {
      const error = events.restore(id, bytes);
      if (error !== undefined) {
        host.log(`skipped stored event ${id}: ${error.message}`);
      }
    }
    this.home = new Home(
      publicKey(account),
      events,
      (id, bytes) => store.addEvent(id, bytes),
      (device, packets) => host.sendTo(device.toUpperCase(), packets)
    );
    this.home.markRead(store.readMarks());
    const sends: [GraphId, EventId][] = [];
    for (const id of events.ids) {
      const event = events.lookup(id)!;
      this.#received(id, event);
      const c = event.content;
      if (c.type === "sent" || c.type === "delivered") {
        this.#marks.add(`${c.type} ${c.intent}`);
      } else if (c.type === "fileEnded") {
        this.#marks.add(`ended ${c.file}`);
      } else if (c.type === "refused") {
        this.#marks.add(`sent ${c.event}`);
      } else if (
        (c.type === "send" || c.type === "sendPrivately") &&
        event.author !== this.home.account
      ) {
        sends.push([event.graph, id]);
      }
    }
    // Re-queue unsent device messages on startup. If a message is pending in
    // the local chat, #sendWaiting will skip it; otherwise it will wait until
    // the chat is available.
    for (const [graph, id] of sends) {
      if (!this.#marks.has(`sent ${id}`)) {
        this.#waiting.set(graph, [...(this.#waiting.get(graph) ?? []), id]);
      }
    }
  }

  /** Current home state (linked devices and active pairing link) used by the UI. */
  get state(): HomeState {
    const infos = this.home.state.deviceInfos;
    const devices: Device[] = [...this.home.devices]
      .map(([pk, name]) => {
        const online = pk === this.home.account || this.#online.has(pk);
        return {
          key: pk.toUpperCase(),
          name: pk === this.home.account ? this.#name : name,
          self: pk === this.home.account,
          home: pk === this.home.account,
          online,
          info: infos.get(pk) ?? null,
          lastOnline: online ? null : this.#host.lastOnline(pk),
        };
      })
      .sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name));
    return { devices, pairing: this.#pairing };
  }

  isDevice(key: string): boolean {
    return this.home.isDevice(keyOf(key));
  }

  /**
   * Initialise this profile as the home device by writing the device entry and
   * importing existing chat history (preserving original message timestamps).
   */
  begin(): void {
    this.home.write(this.#account, { type: "device", pk: this.home.account, name: this.#name });
    const state = this.#host.snapshot();
    const chats: [ChatRef, string][] = [
      ...state.contacts.map((c): [ChatRef, string] => [
        { key: c.publicKey, chatKind: "friend" },
        c.name,
      ]),
      ...state.groups.map((g): [ChatRef, string] => [{ key: g.chatId, chatKind: g.kind }, ""]),
    ];
    for (const [chat, name] of chats) {
      const count = this.#store.count(chat.key);
      for (let index = 0; index < count; index++) {
        const message = this.#store.message(chat.key, index);
        if (message?.file !== undefined) {
          this.file(chat, message);
        } else if (message !== undefined && message.event === undefined) {
          this.#record(chat, message, name);
        }
      }
    }
    this.#waiting.clear();
    this.#reconcile();
  }

  /** Generate a new pairing URI using `random` bytes. This replaces any previous pairing link. */
  pair(random: Uint8Array): void {
    const code = hex(random);
    this.home.pairWith(code, Date.now());
    this.#pairing = `tox:${this.#host.snapshot().address}?pair=${code}`;
  }

  /**
   * Check whether a friend request contains the active pairing code. If it
   * matches, the pairing link is cleared so it cannot be reused.
   */
  pairs(message: string): boolean {
    if (!this.home.pairs(message, Date.now())) {
      return false;
    }
    this.#pairing = null;
    return true;
  }

  /** Update a linked device name in the account graph if it has changed. */
  named(key: string, name: string): void {
    const pk = keyOf(key);
    if (this.home.devices.get(pk) !== name) {
      this.home.write(this.#account, { type: "device", pk, name });
    }
  }

  removeDevice(key: string): void {
    const pk = keyOf(key);
    if (this.home.isDevice(pk)) {
      this.home.write(this.#account, { type: "deviceGone", pk });
    }
  }

  online(key: string, online: boolean): void {
    const pk = keyOf(key);
    if (online) {
      this.#online.add(pk);
      this.home.online(pk);
      // Re-request any blobs that were still pending in a previous session.
      for (const [blob, fetches] of this.#fetches) {
        if (fetches.some((f) => f.device === pk) && this.#host.fetch(key, blob)) {
          this.home.wantBlob(pk, blob);
        }
      }
    } else {
      this.#online.delete(pk);
      this.home.offline(pk);
    }
    this.reconcileSoon();
  }

  /** Set all linked devices offline (e.g. when Tox restarts). */
  disconnected(): void {
    for (const pk of this.#online) {
      this.home.offline(pk);
    }
    this.#online.clear();
  }

  /** Process an incoming lossless device packet. */
  packet(key: string, data: Uint8Array): void {
    const pk = keyOf(key);
    this.#took(pk, this.home.received(pk, data));
  }

  // Chat event logging.

  received(chat: ChatRef, message: Message): void {
    const contact = this.#host.snapshot().contacts.find((c) => c.publicKey === chat.key);
    this.#record(chat, message, contact?.name ?? "");
  }

  /**
   * Write a locally composed outgoing message (possibly split into multiple
   * parts) to the event log.
   */
  wrote(chat: ChatRef, parts: readonly Message[]): void {
    const first = parts[0];
    if (first === undefined) {
      return;
    }
    const id = this.home.write(
      this.#graphOf(chat),
      this.#outgoing(chat, { ...first, text: parts.map((p) => p.text).join("") }),
      first.time
    );
    for (const part of parts) {
      this.#store.setMessageEvent(chat.key, part.index, id);
    }
  }

  /** Write a `sent` event once toxcore accepts a message. */
  accepted(chat: ChatRef, message: Message): void {
    this.#mark(chat, "sent", message);
  }

  /** Write a `delivered` event once all parts of the message are no longer pending. */
  delivered(chat: ChatRef, message: Message): void {
    const waiting = this.#store
      .pending(chat.key)
      .some((index) => this.#store.message(chat.key, index)?.event === message.event);
    if (!waiting) {
      this.#mark(chat, "delivered", message);
    }
  }

  /** Write call start and end events for a completed call entry. */
  called(chat: ChatRef, message: Message): void {
    this.received(chat, message);
  }

  /**
   * Write the local response to a chat invite so other linked devices will
   * dismiss it. `chat` should be the hex ID of the joined chat, or null if
   * joining failed or the invite was declined.
   */
  answered(invite: Invite, join: boolean, chat: string | null): void {
    const data = invite.data.toLowerCase();
    const found = [...this.home.state.invites].find(([, i]) => hex(i.data) === data);
    if (found === undefined) {
      return;
    }
    const [id, recorded] = found;
    this.home.write(this.#account, { type: "answerInvite", invite: id, join, password: null });
    if (join) {
      this.home.write(this.#account, {
        type: "inviteJoined",
        invite: id,
        chat: chat === null ? null : chatOf(recorded.kind, chat),
        needsPassword: false,
      });
    }
  }

  /**
   * Write sync events for a friend file transfer when it starts and when it
   * finishes (or stops).
   */
  file(chat: ChatRef, message: Message): void {
    const file = message.file;
    if (file === undefined || chat.chatKind !== "friend") {
      return;
    }
    let event = message.event as EventId | undefined;
    if (event === undefined) {
      const contact = this.#host.snapshot().contacts.find((c) => c.publicKey === chat.key);
      event = this.#write(
        this.#graphOf(chat),
        {
          type: "file",
          sender: message.outgoing ? this.#host.snapshot().name : (contact?.name ?? ""),
          fileId: file.id === undefined ? null : fromHex(file.id),
          name: message.text,
          size: file.size,
          incoming: !message.outgoing,
          blob: null,
        },
        message.time
      );
      this.#store.setMessageEvent(chat.key, message.index, event);
    }
    if ((file.state === "done" || file.state === "stopped") && !this.#marks.has(`ended ${event}`)) {
      const path = file.state === "done" ? file.path : undefined;
      const blob = path === undefined ? null : hashFile(this.#files, path).blob;
      if (blob !== null) {
        this.#store.setBlobPath(blob, path!);
      }
      this.#ended(chat, event, blob);
    }
  }

  /**
   * Handle completion of a device blob fetch. `path` is null if the transfer
   * failed or the device did not have the blob.
   */
  blobCame(blob: BlobId, path: string | null): void {
    const fetches = this.#fetches.get(blob) ?? [];
    this.#fetches.delete(blob);
    for (const fetch of fetches) {
      if (fetch.type === "avatar") {
        if (path !== null) {
          this.#host.setAvatar(readAll(this.#files, path));
        }
      } else if (path !== null) {
        this.#host.sendFileFor(
          fetch.key,
          { uri: path, name: fetch.name, size: fetch.size },
          fetch.intent
        );
      } else {
        this.#ended({ key: fetch.key, chatKind: "friend" }, fetch.intent, null);
      }
    }
  }

  /**
   * Write a `fileEnded` event. If the transfer succeeded, `blob` is included so
   * linked devices can fetch it.
   */
  #ended(chat: ChatRef, file: EventId, blob: BlobId | null): void {
    this.#marks.add(`ended ${file}`);
    this.home.write(this.#graphOf(chat), { type: "fileEnded", file, ok: blob !== null, blob });
  }

  /**
   * Fetch a blob for a pending file transfer or avatar update. If we have the
   * blob locally, the callback runs right away.
   */
  #fetch(blob: BlobId, fetch: Fetch): void {
    const here = this.#store.blobPath(blob) ?? this.#host.fetched(blob);
    if (here !== undefined && this.#files.sizeOf(here) >= 0) {
      this.#fetches.set(blob, [fetch]);
      this.blobCame(blob, here);
      return;
    }
    this.#fetches.set(blob, [...(this.#fetches.get(blob) ?? []), fetch]);
    if (this.#host.fetch(fetch.device.toUpperCase(), blob)) {
      this.home.wantBlob(fetch.device, blob);
    }
  }

  /** Send a requested blob to a device, or reply with `noBlob` if it cannot be served. */
  #serve(device: PublicKey, blob: BlobId): void {
    const path =
      this.#store.blobPath(blob) ?? this.#host.fetched(blob) ?? this.#host.avatarPath(blob);
    if (path === undefined || !this.#host.serve(device.toUpperCase(), blob, path)) {
      this.home.noBlob(device, blob);
    }
  }

  /**
   * Schedule a reconciliation pass on the next tick to sync profile changes
   * into the account graph. This coalesces multiple updates in the same turn.
   */
  reconcileSoon(): void {
    if (this.#dirty || this.#stopped) {
      return;
    }
    this.#dirty = true;
    setTimeout(() => {
      this.#dirty = false;
      if (!this.#stopped) {
        this.#reconcile();
      }
    }, 0);
  }

  stop(): void {
    this.#stopped = true;
  }

  get #account(): GraphId {
    return accountGraph(this.home.account);
  }

  #graphOf(chat: ChatRef): GraphId {
    return chat.chatKind === "friend"
      ? friendGraph(this.home.account, keyOf(chat.key))
      : chatGraph(chatOf(chat.chatKind, chat.key));
  }

  /**
   * Build the sync event payload for a locally sent message. This uses the
   * group nickname when sending to a group.
   */
  #outgoing(chat: ChatRef, message: Message): Content {
    const s = this.#host.snapshot();
    const group = s.groups.find((g) => g.chatId === chat.key);
    const sender = group?.selfName || s.name;
    const kind = message.action ? "action" : "normal";
    const text = MsgPack.utf8(message.text);
    return message.to === undefined
      ? { type: "send", sender, message: text, kind }
      : { type: "sendPrivately", to: keyOf(message.to.key), sender, message: text, kind };
  }

  /**
   * Convert a stored local message into sync events and save the resulting
   * event ID on the message. This is used both for live messages and initial
   * history import.
   */
  #record(chat: ChatRef, message: Message, name: string): void {
    const graph = this.#graphOf(chat);
    const time = message.time;
    const kind = message.action ? "action" : "normal";
    const text = MsgPack.utf8(message.text);
    let id: EventId;
    if (message.call !== undefined) {
      const call = message.call;
      id = this.#write(
        graph,
        {
          type: "callStarted",
          sender: message.outgoing ? this.#host.snapshot().name : name,
          incoming: !message.outgoing,
          video: call.video,
        },
        time
      );
      this.#write(
        graph,
        {
          type: "callEnded",
          call: id,
          duration: call.outcome === "answered" ? call.seconds : null,
          declined: call.outcome === "declined",
        },
        time
      );
    } else if (message.outgoing) {
      id = this.#write(graph, this.#outgoing(chat, message), time);
      if (message.delivered) {
        this.#mark(chat, chat.chatKind === "friend" ? "delivered" : "sent", { event: id });
      }
    } else {
      const from = message.authorKey === undefined ? null : keyOf(message.authorKey);
      const sender = message.author ?? name;
      id = this.#write(
        graph,
        message.private === true && from !== null
          ? { type: "receivedPrivately", from, sender, message: text, kind }
          : { type: "received", from, sender, message: text, kind },
        time
      );
    }
    this.#store.setMessageEvent(chat.key, message.index, id);
  }

  /** Write a chat event and remember it if it counts as unread. */
  #write(graph: GraphId, content: Content, time: number): EventId {
    const id = this.home.write(graph, content, time);
    this.#received(id, this.home.store.lookup(id)!);
    return id;
  }

  #mark(chat: ChatRef, type: "sent" | "delivered", message: Pick<Message, "event">): void {
    const intent = message.event as EventId | undefined;
    if (intent === undefined || this.#marks.has(`${type} ${intent}`)) {
      return;
    }
    this.#marks.add(`${type} ${intent}`);
    if (type === "delivered" && !this.#marks.has(`sent ${intent}`)) {
      this.#mark(chat, "sent", message);
    }
    this.home.write(this.#graphOf(chat), { type, intent });
  }

  #received(id: EventId, { graph, rank, content: c }: Event): void {
    if (theirs(c) || (c.type === "callEnded" && c.duration === null && !c.declined)) {
      Session.mergeRead([{ graph, rank, event: id }], this.#latest);
    }
  }

  // Account graph reconciliation.

  #reconcile(): void {
    const s = this.#host.snapshot();
    const state = this.home.state;
    const account: Subject = { type: "account" };
    this.#fact(account, { type: "name", name: s.name });
    this.#fact(account, { type: "statusMessage", message: s.statusMessage });
    this.#fact(account, { type: "status", status: STATUSES[s.status] });
    this.#fact(account, { type: "address", address: fromHex(s.address) });
    this.#fact(account, { type: "avatar", blob: this.#avatar(s.address.slice(0, 64)) });
    const info = this.#info();
    if (!says(state.deviceInfos.get(this.home.account), info)) {
      this.home.write(this.#account, {
        type: "deviceInfo",
        device: this.home.account,
        ...info,
      });
    }

    const friends = new Set<PublicKey>();
    for (const contact of s.contacts) {
      const pk = keyOf(contact.publicKey);
      friends.add(pk);
      if (state.friends.get(pk)?.wanted !== true) {
        this.home.write(this.#account, {
          type: "wantFriend",
          pk,
          requestMessage: null,
          nospam: null,
        });
      }
      const friend: Subject = { type: "friend", pk };
      this.#fact(friend, { type: "name", name: contact.name });
      this.#fact(friend, { type: "statusMessage", message: contact.statusMessage });
      this.#fact(friend, { type: "avatar", blob: this.#avatar(contact.publicKey) });
      this.#chatState(friendGraph(this.home.account, pk), contact.mute, contact.unread);
    }
    const requests = new Map(s.requests.map((r) => [keyOf(r.publicKey), r.message]));
    for (const [pk, message] of requests) {
      if (!friends.has(pk) && state.friends.get(pk)?.request !== message) {
        this.home.write(this.#account, { type: "friendRequest", pk, message });
      }
    }
    for (const [pk, friend] of state.friends) {
      const gone = friend.wanted ? !friends.has(pk) : friend.request !== null && !requests.has(pk);
      if (gone && !this.home.isDevice(pk) && pk !== this.home.account) {
        this.home.write(this.#account, { type: "unwantFriend", pk });
      }
    }

    const chats = new Set<GraphId>();
    for (const group of s.groups) {
      const chat = chatOf(group.kind, group.chatId);
      chats.add(chatGraph(chat));
      this.#chat(chat, group);
      this.#chatState(chatGraph(chat), group.mute, group.unread);
      this.#sendWaiting(chatGraph(chat));
    }
    for (const [subject, value] of state.facts.all()) {
      if (
        subject.type === "chat" &&
        value.type === "joined" &&
        value.joined &&
        !chats.has(chatGraph(subject.chat))
      ) {
        this.#fact(subject, { type: "joined", joined: false });
      }
    }
    const recorded = [...state.invites.values()].map((i) => hex(i.data));
    for (const invite of s.invites) {
      if (!recorded.includes(invite.data.toLowerCase())) {
        this.home.write(this.#account, {
          type: "chatInvite",
          from: keyOf(invite.friend),
          kind: invite.kind ?? "group",
          name: invite.groupName,
          invite: fromHex(invite.data),
        });
      }
    }
    this.home.setLive(this.#live(s));
  }

  #avatar(key: string): BlobId | null {
    return (this.#store.avatar(key)?.toLowerCase() as BlobId | undefined) ?? null;
  }

  /** Write the persistent facts for a joined group or conference. */
  #chat(chat: ChatId, group: GroupContact): void {
    const subject: Subject = { type: "chat", chat };
    this.#fact(subject, { type: "joined", joined: true });
    this.#fact(subject, { type: "name", name: group.name });
    if (group.selfName !== "") {
      this.#fact(subject, { type: "selfName", name: group.selfName });
    }
    if (group.kind !== "group" || !group.joined) {
      return;
    }
    this.#fact(subject, { type: "topic", topic: group.topic });
    this.#fact(subject, { type: "role", role: group.selfRole });
    this.#fact(subject, { type: "privacy", privacy: group.privacy });
    this.#fact(subject, { type: "password", password: group.password });
    this.#fact(subject, { type: "peerLimit", limit: group.peerLimit });
    this.#fact(subject, { type: "topicLock", locked: group.topicLock });
    const self = this.#host.selfKey(group.chatId);
    if (self !== undefined) {
      this.#fact(subject, { type: "selfKey", pk: keyOf(self) });
    }
  }

  /** Sync the mute setting and read marker for a chat graph. */
  #chatState(graph: GraphId, mute: Mute | null, unread: number): void {
    this.#setMute(graph, mute);
    const latest = this.#latest.get(graph);
    const read = this.home.readMark(graph);
    if (unread === 0 && latest !== undefined && (read === undefined || read[0] < latest[0])) {
      const mark = { graph, rank: latest[0], event: latest[1] };
      this.#store.addReadMark(mark);
      this.home.markRead([mark]);
    }
  }

  /** Write a persistent fact to the account graph if it differs from the current value. */
  #fact(subject: Subject, value: Value): void {
    const same = this.home.state.facts.of(subject).some((v) => sameValue(v, value));
    if (!same) {
      this.home.write(this.#account, { type: "fact", subject, value });
    }
  }

  #setMute(graph: GraphId, mute: Mute | null): void {
    const scope = { type: "conversation", graph } as const;
    const kept = this.home.state.settings.get(scopeKey(scope))?.get(MUTE_KIND)?.setting;
    const value = kept?.value;
    if (mute === null) {
      if (kept !== undefined) {
        this.home.write(this.#account, { type: "clearSetting", scope, kind: MUTE_KIND });
      }
    } else if (
      value?.type !== "mute" ||
      value.until !== mute.until ||
      value.mentions !== mute.mentions
    ) {
      const setting = { type: "mute", until: mute.until, mentions: mute.mentions } as const;
      this.home.write(this.#account, {
        type: "setting",
        scope,
        setting: kept === undefined ? new Kept(setting) : kept.with(setting),
      });
    }
  }

  /**
   * Build the current ephemeral live facts (connection states, statuses, typing
   * indicators, last-online timestamps, and group peers).
   */
  #live(s: SessionState): Facts {
    const live = new Facts();
    live.set({ type: "account" }, { type: "connection", connection: CONNECTIONS[s.connection] });
    live.set({ type: "account" }, { type: "callRelay", relays: true });
    if (s.call !== null && s.call.phase !== "calling") {
      live.set(
        { type: "friend", pk: keyOf(s.call.key) },
        {
          type: "call",
          state:
            s.call.phase === "ringing"
              ? { type: "ringing", video: s.call.video }
              : { type: "answered" },
        }
      );
    }
    for (const contact of s.contacts) {
      if (contact.connection !== "NONE") {
        const friend: Subject = { type: "friend", pk: keyOf(contact.publicKey) };
        live.set(friend, { type: "connection", connection: CONNECTIONS[contact.connection] });
        live.set(friend, { type: "status", status: STATUSES[contact.status] });
        if (contact.typing) {
          live.set(friend, { type: "typing", typing: true });
        }
      } else {
        this.#lastOnline(live, keyOf(contact.publicKey));
      }
    }
    for (const pk of this.home.devices.keys()) {
      if (this.#online.has(pk)) {
        live.set({ type: "friend", pk }, { type: "connection", connection: "udp" });
      } else if (pk !== this.home.account) {
        this.#lastOnline(live, pk);
      }
    }
    for (const group of s.groups) {
      const chat = chatOf(group.kind, group.chatId);
      for (const peer of group.peers) {
        const subject: Subject = { type: "peer", chat, pk: keyOf(peer.publicKey) };
        live.set(subject, { type: "present", present: true });
        live.set(subject, { type: "name", name: peer.name });
        live.set(subject, { type: "role", role: peer.role });
        live.set(subject, { type: "status", status: STATUSES[peer.status] });
      }
    }
    return live;
  }

  #lastOnline(live: Facts, pk: PublicKey): void {
    const time = this.#host.lastOnline(pk);
    if (time !== null) {
      live.set({ type: "friend", pk }, { type: "lastOnline", time });
    }
  }

  // Device events.

  #took(device: PublicKey, taken: Taken): void {
    for (const [id, event] of taken.events) {
      this.#carryOut(device, id, event.graph, event.content);
    }
    for (const mark of taken.read) {
      this.#store.addReadMark(mark);
      this.#readUpTo(mark.graph, mark.rank);
    }
    if (taken.wantBlob !== null) {
      this.#serve(device, taken.wantBlob);
    }
    if (taken.noBlob !== null) {
      this.blobCame(taken.noBlob, null);
    }
    if (taken.call !== null) {
      this.#host.callFor(device.toUpperCase(), taken.call.friend.toUpperCase(), taken.call.action);
    }
    if (taken.events.length > 0) {
      this.#host.changed();
    }
    this.reconcileSoon();
  }

  /**
   * Mark a chat read that a device read up to `rank`. We may have a newer
   * message that the device doesn't know.
   */
  #readUpTo(graph: GraphId, rank: number): void {
    const found = this.#chatAt(graph);
    const latest = this.#latest.get(graph);
    if (found !== undefined && (latest === undefined || latest[0] <= rank)) {
      this.#host.markRead(found.chat.key);
    }
  }

  /** Look up the local friend or group chat corresponding to a graph ID. */
  #chatAt(graph: GraphId): { chat: ChatRef; group: GroupContact | undefined } | undefined {
    const s = this.#host.snapshot();
    const contact = s.contacts.find(
      (c) => this.#graphOf({ key: c.publicKey, chatKind: "friend" }) === graph
    );
    if (contact !== undefined) {
      return { chat: { key: contact.publicKey, chatKind: "friend" }, group: undefined };
    }
    const group = s.groups.find((g) => chatGraph(chatOf(g.kind, g.chatId)) === graph);
    return group === undefined
      ? undefined
      : { chat: { key: group.chatId, chatKind: group.kind }, group };
  }

  #carryOut(device: PublicKey, id: EventId, graph: GraphId, c: Content): void {
    const host = this.#host;
    const s = host.snapshot();
    const requested = (pk: PublicKey): boolean => s.requests.some((r) => keyOf(r.publicKey) === pk);
    const befriended = (pk: PublicKey): boolean =>
      s.contacts.some((r) => keyOf(r.publicKey) === pk);
    switch (c.type) {
      case "send":
      case "sendPrivately":
        this.#sendFor(graph, id, c);
        break;
      case "file": {
        const found = this.#chatAt(graph);
        if (found?.chat.chatKind !== "friend") {
          this.#refuse(graph, id);
        } else if (c.blob !== null) {
          const fetch = {
            type: "file",
            device,
            intent: id,
            key: found.chat.key,
            name: c.name,
            size: c.size,
          } as const;
          this.#fetch(c.blob, fetch);
        }
        break;
      }
      case "fileAnswered": {
        const key = this.#chatAt(graph)?.chat.key;
        const index =
          key === undefined
            ? undefined
            : this.#store.files(key).find((i) => this.#store.message(key, i)?.event === c.file);
        if (key !== undefined && index !== undefined) {
          host.answerFile(key, index, c.accepted);
        }
        break;
      }
      case "readUpTo":
        this.#readUpTo(c.graph, c.rank);
        break;
      case "wish":
        this.#wish(device, c.subject, c.value);
        break;
      case "wantFriend":
        if (requested(c.pk)) {
          host.accept(c.pk.toUpperCase());
        } else if (!befriended(c.pk)) {
          host.befriend(fromHex(c.pk), c.nospam, c.requestMessage);
        }
        break;
      case "unwantFriend":
        if (requested(c.pk)) {
          host.decline(c.pk.toUpperCase());
        } else if (befriended(c.pk)) {
          host.remove(c.pk.toUpperCase());
        }
        break;
      case "setting":
      case "clearSetting": {
        const found = c.scope.type === "conversation" ? this.#chatAt(c.scope.graph) : undefined;
        const kept = this.home.state.settings.get(scopeKey(c.scope))?.get(MUTE_KIND)?.setting;
        if (found !== undefined) {
          const value = kept?.value;
          host.setMute(
            found.chat.key,
            value?.type === "mute" ? { until: value.until, mentions: value.mentions } : null
          );
        }
        break;
      }
      case "newChat": {
        const chat = host.createChat(c.kind, c.name, c.privacy);
        this.home.write(this.#account, {
          type: "chatJoined",
          intent: id,
          chat: chat === null ? null : chatOf(c.kind, chat),
        });
        break;
      }
      case "joinChat": {
        const chat = host.joinChat(hex(c.chatId).toUpperCase(), c.password ?? "");
        this.home.write(this.#account, {
          type: "chatJoined",
          intent: id,
          chat: chat === null ? null : chatOf("group", chat),
        });
        break;
      }
      case "inviteToChat":
        host.invite(c.chat.id.toUpperCase(), c.friend.toUpperCase());
        break;
      case "answerInvite": {
        const recorded = this.home.state.invites.get(c.invite);
        const invite = s.invites.find(
          (i) => i.data.toLowerCase() === hex(recorded?.data ?? new Uint8Array())
        );
        if (recorded === undefined) {
          break;
        }
        if (invite === undefined) {
          // The invite is no longer pending (probably answered by another
          // device). If this device wanted to join, report whether we are now
          // in the chat.
          if (c.join) {
            const { chat } = recorded;
            const joined = this.home.state.joinedChats.some(
              (j) => chat !== null && chatGraph(j) === chatGraph(chat)
            );
            this.home.write(this.#account, {
              type: "inviteJoined",
              invite: c.invite,
              chat: joined ? chat : null,
              needsPassword: false,
            });
          }
          break;
        }
        if (c.join) {
          const chat = host.joinInvite(invite, c.password ?? "");
          this.home.write(this.#account, {
            type: "inviteJoined",
            invite: c.invite,
            chat: chat === null ? null : chatOf(recorded.kind, chat),
            needsPassword: false,
          });
        } else {
          host.declineInvite(invite);
        }
        break;
      }
      case "deviceGone":
        host.forgetDevice(c.pk.toUpperCase());
        break;
      default:
        break;
    }
  }

  /** Send a device message right away, or keep it in `#waiting` if the home is not in that chat. */
  #sendFor(
    graph: GraphId,
    id: EventId,
    c: Extract<Content, { type: "send" | "sendPrivately" }>
  ): void {
    const found = this.#chatAt(graph);
    if (found === undefined) {
      this.#waiting.set(graph, [...(this.#waiting.get(graph) ?? []), id]);
      return;
    }
    const to =
      c.type === "sendPrivately"
        ? {
            key: c.to.toUpperCase(),
            name: found.group?.peers.find((p) => p.publicKey === c.to.toUpperCase())?.name ?? "",
          }
        : undefined;
    this.#host.sendFor(found.chat, decode(c.message), c.kind === "action", id, to);
  }

  /** Flush any queued device messages now that the chat is available. */
  #sendWaiting(graph: GraphId): void {
    const waiting = this.#waiting.get(graph);
    if (waiting === undefined) {
      return;
    }
    this.#waiting.delete(graph);
    const key = this.#chatAt(graph)?.chat.key;
    // Skip messages that are pending in the local chat store.
    const held = new Set(
      key === undefined
        ? []
        : this.#store.pending(key).map((index) => this.#store.message(key, index)?.event)
    );
    for (const id of waiting) {
      const c = this.home.store.lookup(id)?.content;
      if ((c?.type === "send" || c?.type === "sendPrivately") && !held.has(id)) {
        this.#sendFor(graph, id, c);
      }
    }
  }

  #refuse(graph: GraphId, id: EventId): void {
    const conference = this.#chatAt(graph)?.chat.chatKind === "conference";
    this.home.write(graph, {
      type: "refused",
      event: id,
      reason: conference
        ? "Conferences don't take files."
        : "This home doesn't share files in groups.",
    });
  }

  #wish(device: PublicKey, subject: Subject, value: Value): void {
    const host = this.#host;
    if (subject.type === "account") {
      if (value.type === "avatar") {
        if (value.blob === null) host.setAvatar(null);
        else this.#fetch(value.blob, { type: "avatar", device });
      } else if (value.type === "name") host.setName(value.name);
      else if (value.type === "statusMessage") host.setStatusMessage(value.message);
      else if (value.type === "status") host.setStatus(TOX_STATUSES[value.status]);
      return;
    }
    if (subject.type === "chat") {
      const id = subject.chat.id.toUpperCase();
      switch (value.type) {
        case "topic":
          host.setTopic(id, value.topic);
          break;
        case "name":
          // Only conferences can rename via the title API; group names cannot be changed.
          if (subject.chat.kind === "conference") host.setTopic(id, value.name);
          break;
        case "topicLock":
          host.setTopicLock(id, value.locked);
          break;
        case "privacy":
          host.setPrivacy(id, value.privacy);
          break;
        case "password":
          host.setPassword(id, value.password);
          break;
        case "peerLimit":
          host.setPeerLimit(id, value.limit);
          break;
        case "selfName":
          host.setGroupName(id, value.name);
          break;
        case "joined":
          if (!value.joined) host.leave(id);
          break;
        default:
          break;
      }
      return;
    }
    if (subject.type === "peer") {
      const id = subject.chat.id.toUpperCase();
      if (value.type === "role") host.setRole(id, subject.pk.toUpperCase(), value.role);
      else if (value.type === "present" && !value.present) host.kick(id, subject.pk.toUpperCase());
    }
  }
}

/** Parse a hex public key string into a sync `PublicKey`. */
function keyOf(key: string): PublicKey {
  return publicKey(fromHex(key));
}

function chatOf(kind: "group" | "conference", id: string): ChatId {
  return { kind, id: id.toLowerCase() };
}

function sameValue(a: Value, b: Value): boolean {
  return JSON.stringify(a, hexBytes) === JSON.stringify(b, hexBytes);
}

function hexBytes(_key: string, value: unknown): unknown {
  return value instanceof Uint8Array ? hex(value) : value;
}

/** Read the entire contents of a file into a byte array. */
function readAll(files: Files, path: string): Uint8Array {
  const handle = files.openRead(path);
  try {
    return files.read(handle, 0, Math.max(0, files.sizeOf(path)));
  } finally {
    files.close(handle);
  }
}
