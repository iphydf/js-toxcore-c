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
  type BlobId,
  type CallAction,
  type ChatId,
  type Content,
  type DeviceInfo,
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
  type Role,
  type SessionState,
} from "./model.ts";
import type { Invite, Message, Mute, Recipient, Store } from "./store.ts";
import { decode } from "./text.ts";
import type { Files, Source } from "./transfers.ts";

const STATUSES = { NONE: "online", AWAY: "away", BUSY: "busy" } as const;
const TOX_STATUSES = { online: "NONE", away: "AWAY", busy: "BUSY" } as const;
const CONNECTIONS = { NONE: "none", TCP: "tcp", UDP: "udp" } as const;

/** Local profile actions for the home. */
export interface HomeHost {
  snapshot(): SessionState;
  /** Log an error for developers. */
  log(message: string): void;
  /** When a friend or device was last online, in ms since the epoch, or null if never. */
  lastOnline(key: string): number | null;
  /** Send a device message to a chat. Each part gets `intent` as event. */
  sendFor(chat: ChatRef, text: string, action: boolean, intent: EventId, to?: Recipient): void;
  /** Clear unread messages after a device read them. */
  markRead(key: string): void;
  setName(name: string): void;
  setStatusMessage(statusMessage: string): void;
  setStatus(status: UserStatus): void;
  accept(key: string): void;
  decline(key: string): void;
  remove(key: string): void;
  setMute(key: string, mute: Mute | null): void;
  /** Add a friend. Send a request only if the nospam is known. */
  befriend(pk: Uint8Array, nospam: number | null, message: string | null): void;
  /** Start a chat. Return its hex ID, or null on failure. */
  createChat(
    kind: "group" | "conference",
    name: string,
    privacy: "public" | "private"
  ): string | null;
  /** Join a public group. Return its hex ID, or null on failure. */
  joinChat(chatId: string, password: string): string | null;
  /** Accept an invite. Return the hex chat ID, or null on failure. */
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
  /** Get our group public key in hex. */
  selfKey(chatId: string): string | undefined;
  /** Delete the Tox friend of a device that is gone. */
  forgetDevice(key: string): void;
  /** Give packets to a device, in order. */
  sendTo(key: string, packets: readonly Uint8Array[]): void;
  /** Call after devices change. */
  changed(): void;
  /** Get the path of a blob fetched from a device, if it's here. */
  fetched(blob: BlobId): string | undefined;
  /** Get ready for a blob from a device. Return false if it's here or on its way. */
  fetch(device: string, blob: BlobId): boolean;
  /** Send a device a blob from a file. Return false if toxcore refused. */
  serve(device: string, blob: BlobId, path: string): boolean;
  /** Get the file of an avatar by its blob ID. */
  avatarPath(blob: BlobId): string | undefined;
  /** Send a device file to a friend. */
  sendFileFor(key: string, source: Source, intent: EventId): void;
  /** Accept or decline a file of a friend. */
  answerFile(key: string, index: number, accept: boolean): void;
  setAvatar(png: Uint8Array | null): void;
  /** Connect a device to a friend call. A hang-up ends it. */
  callFor(device: string, friend: string, action: CallAction): void;
}

/** A device file or avatar that needs a blob. */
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
 * A local profile as the home of linked devices. We record chats and the
 * account as sync events, and carry out device events.
 */
export class HomeSide {
  readonly home: Home;
  readonly #store: Store;
  readonly #host: HomeHost;
  readonly #files: Files;
  readonly #name: string;
  readonly #info: () => DeviceInfo;
  /** The devices that are online. */
  readonly #online = new Set<PublicKey>();
  /** The `sent` and `delivered` marks written, as "type intent". */
  readonly #marks = new Set<string>();
  /** The newest received event of each chat, for read markers. */
  readonly #latest = new Map<GraphId, readonly [number, EventId]>();
  /** Device messages to chats that the home's Tox lost. They go once it's back. */
  readonly #waiting = new Map<GraphId, EventId[]>();
  /** Device files and avatars that wait for their blobs. */
  readonly #fetches = new Map<BlobId, Fetch[]>();
  #pairing: string | null = null;
  #dirty = false;
  #stopped = false;

  /**
   * The home shows as `name` in the device list, like "Pixel 9 (JS Tox)". It
   * describes itself with `info`.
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
    const sends: [GraphId, EventId][] = [];
    for (const id of events.ids) {
      const event = events.lookup(id)!;
      const c = event.content;
      if (c.type === "sent" || c.type === "delivered") {
        this.#marks.add(`${c.type} ${c.intent}`);
      } else if (c.type === "fileEnded") {
        this.#marks.add(`ended ${c.file}`);
      } else if (c.type === "refused") {
        this.#marks.add(`sent ${c.event}`);
      } else if (c.type === "received" || c.type === "receivedPrivately") {
        this.#received(event.graph, event.rank, id);
      } else if (
        (c.type === "send" || c.type === "sendPrivately") &&
        event.author !== this.home.account
      ) {
        sends.push([event.graph, id]);
      }
    }
    // Unsent device messages wait in the chat, or here for a lost chat.
    for (const [graph, id] of sends) {
      if (!this.#marks.has(`sent ${id}`)) {
        this.#waiting.set(graph, [...(this.#waiting.get(graph) ?? []), id]);
      }
    }
  }

  /** The state of the home for the UI. */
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

  /** Become the home: record this device and the history. Old messages keep their times. */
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

  /** Make a new pairing link from `random` bytes. */
  pair(random: Uint8Array): void {
    const code = hex(random);
    this.home.pairWith(code, Date.now());
    this.#pairing = `tox:${this.#host.snapshot().address}?pair=${code}`;
  }

  /** Check a friend request for the pairing code. The code is then used up. */
  pairs(message: string): boolean {
    if (!this.home.pairs(message, Date.now())) {
      return false;
    }
    this.#pairing = null;
    return true;
  }

  /** Record a device name. */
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
      // Ask again for blobs from the last session.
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

  /** End the sessions, as when Tox restarts. */
  disconnected(): void {
    for (const pk of this.#online) {
      this.home.offline(pk);
    }
    this.#online.clear();
  }

  /** Handle a device packet. */
  packet(key: string, data: Uint8Array): void {
    const pk = keyOf(key);
    this.#took(pk, this.home.received(pk, data));
  }

  // Recording the chats.

  received(chat: ChatRef, message: Message): void {
    const contact = this.#host.snapshot().contacts.find((c) => c.publicKey === chat.key);
    this.#record(chat, message, contact?.name ?? "");
  }

  /** Record a message written here, in parts. */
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

  /** Record that toxcore took a message. */
  accepted(chat: ChatRef, message: Message): void {
    this.#mark(chat, "sent", message);
  }

  /** Record delivery once all parts arrived. */
  delivered(chat: ChatRef, message: Message): void {
    const waiting = this.#store
      .pending(chat.key)
      .some((index) => this.#store.message(chat.key, index)?.event === message.event);
    if (!waiting) {
      this.#mark(chat, "delivered", message);
    }
  }

  /** Record how a call went. */
  called(chat: ChatRef, message: Message): void {
    this.received(chat, message);
  }

  /**
   * Record an answer to an invite given on this device, for the others to
   * drop the invite. `chat` is the hex ID of the joined chat, or null.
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

  /** Record a file when it starts and when it ends. */
  file(chat: ChatRef, message: Message): void {
    const file = message.file;
    if (file === undefined || chat.chatKind !== "friend") {
      return;
    }
    let event = message.event as EventId | undefined;
    if (event === undefined) {
      const contact = this.#host.snapshot().contacts.find((c) => c.publicKey === chat.key);
      event = this.home.write(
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

  /** A blob from a device came, whole or not. */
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

  /** Write a file end. Complete files carry their blob. */
  #ended(chat: ChatRef, file: EventId, blob: BlobId | null): void {
    this.#marks.add(`ended ${file}`);
    this.home.write(this.#graphOf(chat), { type: "fileEnded", file, ok: blob !== null, blob });
  }

  /** Get a blob from a device for a file or an avatar. */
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

  /** Serve a requested blob, or answer that we lack it. */
  #serve(device: PublicKey, blob: BlobId): void {
    const path =
      this.#store.blobPath(blob) ?? this.#host.fetched(blob) ?? this.#host.avatarPath(blob);
    if (path === undefined || !this.#host.serve(device.toUpperCase(), blob, path)) {
      this.home.noBlob(device, blob);
    }
  }

  /** Bring the account graph in line with the profile, after the changes in this turn. */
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

  /** Get the content of a message written here. */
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

  /** Write the events of a stored message and save its event ID. */
  #record(chat: ChatRef, message: Message, name: string): void {
    const graph = this.#graphOf(chat);
    const time = message.time;
    const kind = message.action ? "action" : "normal";
    const text = MsgPack.utf8(message.text);
    let id: EventId;
    if (message.call !== undefined) {
      const call = message.call;
      id = this.home.write(
        graph,
        {
          type: "callStarted",
          sender: message.outgoing ? this.#host.snapshot().name : name,
          incoming: !message.outgoing,
          video: call.video,
        },
        time
      );
      this.home.write(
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
      id = this.home.write(graph, this.#outgoing(chat, message), time);
      if (message.delivered) {
        this.#mark(chat, chat.chatKind === "friend" ? "delivered" : "sent", { event: id });
      }
    } else {
      const from = message.authorKey === undefined ? null : keyOf(message.authorKey);
      const sender = message.author ?? name;
      id = this.home.write(
        graph,
        message.private === true && from !== null
          ? { type: "receivedPrivately", from, sender, message: text, kind }
          : { type: "received", from, sender, message: text, kind },
        time
      );
      this.#received(graph, this.home.store.lookup(id)!.rank, id);
    }
    this.#store.setMessageEvent(chat.key, message.index, id);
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

  #received(graph: GraphId, rank: number, id: EventId): void {
    const old = this.#latest.get(graph);
    if (old === undefined || rank > old[0] || (rank === old[0] && id > old[1])) {
      this.#latest.set(graph, [rank, id]);
    }
  }

  // Keeping the account graph in line.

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

  /** Write the kept facts of a chat. */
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

  /** Write the mute setting and the read marker of a chat. */
  #chatState(graph: GraphId, mute: Mute | null, unread: number): void {
    this.#setMute(graph, mute);
    const latest = this.#latest.get(graph);
    const read = this.home.state.read.get(graph);
    if (unread === 0 && latest !== undefined && read?.[1] !== latest[1]) {
      this.home.write(this.#account, {
        type: "readUpTo",
        graph,
        event: latest[1],
        rank: latest[0],
      });
    }
  }

  /** Write a kept fact unless already set. */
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

  /** Get live facts: connections, statuses, typing, last online times and group peers. */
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

  /** Look up a local chat by graph. */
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
      case "readUpTo": {
        const found = this.#chatAt(c.graph);
        if (found !== undefined) {
          host.markRead(found.chat.key);
        }
        break;
      }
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
          // Another device answered it first.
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

  /** Send a device message, or keep it until the home is in the chat again. */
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

  /** Send the device messages that waited for a chat that's back. */
  #sendWaiting(graph: GraphId): void {
    const waiting = this.#waiting.get(graph);
    if (waiting === undefined) {
      return;
    }
    this.#waiting.delete(graph);
    const key = this.#chatAt(graph)?.chat.key;
    // Skip messages already pending in the chat.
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
          // A conference title. Groups can't change their name.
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

/** Get the sync key of a public key in hex. */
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

/** Read a whole file. */
function readAll(files: Files, path: string): Uint8Array {
  const handle = files.openRead(path);
  try {
    return files.read(handle, 0, Math.max(0, files.sizeOf(path)));
  } finally {
    files.close(handle);
  }
}
