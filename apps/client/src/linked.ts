import {
  type Connection,
  type Friend,
  type Tox,
  type ToxEvent,
  type UserStatus,
} from "js-toxcore-c";
import {
  accountGraph,
  AccountState,
  chatGraph,
  compare,
  decodeMessage,
  DecodeError,
  encodeMessage,
  EventStore,
  Frame,
  friendGraph,
  HELLO,
  Kept,
  MsgPack,
  publicKey,
  refersTo,
  Replica,
  sameChat,
  type Added,
  type BlobId,
  type ChatId,
  type Content,
  type Event,
  type EventId,
  type GraphId,
  type PublicKey,
  type Role as SyncRole,
  type SessionMessage,
  type Subject,
  type Value,
} from "js-toxcore-c/sync";

import { Blobs } from "./blobs.ts";
import { AVCalls, type CallState } from "./calls.ts";
import { mentions, parseAction } from "./conversations.ts";
import { fromHex, toHex } from "./hex.ts";
import {
  APP,
  CALL_TAG,
  compareLast,
  deviceInfo,
  MUTE_KIND,
  Observable,
  pageSize,
  previewText,
  says,
  theirs,
  title,
  type Chat,
  type ChatState,
  type Contact,
  type Device,
  type GroupContact,
  type Peer,
  type Network,
  type Platform,
  type Role,
  type Session,
  type SessionState,
  type Summary,
} from "./model.ts";
import { Bootstrapper } from "./node.ts";
import { Outbox } from "./outbox.ts";
import { Stopwatch } from "./stopwatch.ts";
import {
  muted,
  networkChanged,
  toxOptions,
  type Draft,
  type FileInfo,
  type Invite,
  type Link,
  type Message,
  type Mute,
  type Recipient,
  type Request,
  type Settings,
  type Store,
} from "./store.ts";
import { decode } from "./text.ts";
import type { Source } from "./transfers.ts";

const STATUSES: Record<string, UserStatus> = { online: "NONE", away: "AWAY", busy: "BUSY" };
const SYNC_STATUSES = { NONE: "online", AWAY: "away", BUSY: "busy" } as const;
const CONNECTIONS: Record<string, Connection> = { none: "NONE", tcp: "TCP", udp: "UDP" };

/** Timeout (in ms) before we cancel a call if the home does not connect it. */
const CONNECT_MS = 30_000;

/** Return the value matching `type` from `values`. */
function valueOf<T extends Value["type"]>(
  values: readonly Value[],
  type: T
): Extract<Value, { type: T }> | undefined {
  return values.find((v): v is Extract<Value, { type: T }> => v.type === type);
}

/** Return a friend or peer public key in UI hex format. */
function keyHex(pk: PublicKey): string {
  return pk.toUpperCase();
}

function keyOf(text: string): PublicKey {
  return text.toLowerCase() as PublicKey;
}

/** Get the highest `(rank, id)` pair among `ids`. This returns null if none are indexed. */
function newest(
  index: { rankOf(i: EventId): number | undefined },
  ids: readonly EventId[]
): [number, EventId] | null {
  let top: [number, EventId] | null = null;
  for (const i of ids) {
    const rank = index.rankOf(i);
    if (
      rank !== undefined &&
      (top === null || rank > top[0] || (rank === top[0] && compare(i, top[1]) > 0))
    ) {
      top = [rank, i];
    }
  }
  return top;
}

/**
 * View of a friend or group chat on a linked profile, backed by its sync event
 * graph. This implements the UI `Chat` interface.
 */
class LinkedChat implements Chat {
  readonly receipts: boolean;
  readonly files: boolean;
  readonly graph: GraphId;
  /** Chat identifier used by the UI and notifications. */
  readonly key: string;
  /** Group or conference chat ID (null for friend chats). */
  readonly chat: ChatId | null;
  readonly #session: LinkedSession;
  #chat: Observable<ChatState> | undefined;
  #limit = pageSize;
  visible = false;

  constructor(session: LinkedSession, graph: GraphId, key: string, chat: ChatId | null) {
    this.#session = session;
    this.graph = graph;
    this.key = key;
    this.chat = chat;
    this.receipts = chat === null;
    // File transfers are only supported in friend chats.
    this.files = chat === null;
  }

  readonly subscribe = (listener: () => void): (() => void) => this.#loaded().subscribe(listener);

  readonly snapshot = (): ChatState => this.#loaded().snapshot();

  get draft(): Draft {
    return this.#session.draftOf(this.key);
  }

  setDraft(draft: Draft): void {
    this.#session.setDraft(this.key, draft);
  }

  send(text: string, to?: Recipient): void {
    const { action, body } = parseAction(text);
    if (body !== "") {
      this.#session.send(this, body, action, to);
    }
  }

  sendFiles(files: readonly Source[]): void {
    this.#session.sendFiles(this, files);
  }

  answer(id: string, accept: boolean): void {
    this.#session.answerFile(id as EventId, accept);
  }

  cancel(id: string): void {
    this.#session.answerFile(id as EventId, false);
  }

  open(): () => void {
    this.visible = true;
    this.#session.shown(this);
    return () => {
      this.visible = false;
    };
  }

  loadOlder(): void {
    this.#limit += pageSize;
    this.#session.older(this);
    this.refresh();
  }

  setTyping(): void {}

  /**
   * Recompute and publish the visible message page after new events arrive.
   * This is a no-op if the chat has not been loaded yet.
   */
  refresh(): void {
    if (this.#chat !== undefined) {
      this.#chat.set(this.#session.page(this, this.#limit));
    }
  }

  #loaded(): Observable<ChatState> {
    this.#chat ??= new Observable(this.#session.page(this, this.#limit));
    return this.#chat;
  }
}

/** This map stores follow-up events referencing an event ID. */
type About = ReadonlyMap<EventId, readonly Event[]>;

/**
 * Session for a linked profile where the account itself runs on another
 * device (the home). Our local Tox instance only has a single friend (the
 * home), and we synchronise a copy of the account's event graphs with it.
 * Chats are built from these events, user actions are authored as new
 * events for the home to execute, and files are transferred as blobs.
 *
 * We keep all synced events both in memory and in the persistent store.
 */
export class LinkedSession implements Session {
  readonly #network: Network;
  #bootstrapper: Bootstrapper | undefined;
  readonly #startup: Stopwatch;
  readonly #store: Store;
  readonly #platform: Platform;
  #link: Link;
  readonly #account: PublicKey;
  readonly #accountGraph: GraphId;
  readonly #events = new EventStore();
  readonly #blobs: Blobs;
  /** Blobs that the home reported as unavailable (or that failed to transfer). */
  readonly #missing = new Set<BlobId>();
  #tox: Tox;
  #home: Friend | undefined;
  #replica: Replica;
  #incoming = new Frame.Reassembler();
  readonly #outbox = new Outbox();
  /** Folded account state and the `(rank, id)` of the last folded event. */
  #state = new AccountState();
  #folded: [number, EventId] | null = null;
  /** Timestamp (in ms) of each incoming friend request, keyed by public key. */
  readonly #requested = new Map<PublicKey, number>();
  readonly #chats = new Map<GraphId, LinkedChat>();
  /**
   * Cached latest message and unread count per chat graph. Entries are
   * invalidated when events arrive or ignored peers change.
   */
  readonly #summaries = new Map<GraphId, { last: Message | undefined; unread: number }>();
  /** Stable numeric index assigned to each displayed event. This is used for UI keys. */
  readonly #numbers = new Map<EventId, number>();
  readonly #observable: Observable<SessionState>;
  #calls: AVCalls;
  #ringing: PublicKey | null = null;
  #connecting: ReturnType<typeof setTimeout> | undefined;
  #saving = false;
  #disposed = false;
  readonly #unheld: () => void;

  constructor(store: Store, network: Network, platform: Platform) {
    const link = store.link;
    if (link === undefined) {
      throw new Error("not a linked profile");
    }
    this.#network = network;
    this.#store = store;
    this.#platform = platform;
    this.#link = link;
    this.#startup = new Stopwatch("linked profile", (message) => platform.log(message));
    this.#account = publicKey(fromHex(link.home).subarray(0, 32));
    this.#accountGraph = accountGraph(this.#account);
    this.#blobs = new Blobs(platform.files, `${platform.dir}/blobs`);
    let count = 0;
    for (const [id, bytes] of store.events()) {
      count++;
      const error = this.#events.restore(id, bytes);
      if (error !== undefined) {
        platform.log(`skipped stored event ${id}: ${error.message}`);
      }
    }
    this.#startup.step(`read ${count} events`);
    platform.setStayConnected(store.settings.stayConnected);
    this.#tox = this.#start(store.settings);
    this.#calls = this.#callsOf(this.#tox);
    this.#startup.step("Tox started");
    this.#replica = Replica.of(publicKey(this.#tox.publicKey), this.#account, this.#events);
    for (const mark of store.readMarks()) {
      this.#replica.markRead(mark);
    }
    this.#startup.step("replica made");
    this.#refold();
    this.#startup.step("account folded");
    this.#observable = new Observable(this.#publish());
    this.#startup.step("chats listed");
    this.#hold();
    // Update device metadata whenever the list of accounts in the app changes.
    this.#unheld = platform.holdings.subscribe(() => this.#describe());
  }

  readonly subscribe = (listener: () => void): (() => void) => this.#observable.subscribe(listener);

  readonly snapshot = (): SessionState => this.#observable.snapshot();

  chat(key: string): Chat | undefined {
    const pk = keyOf(key);
    return this.#friendKeys().includes(pk)
      ? this.#chatOf(friendGraph(this.#account, pk), key, null)
      : undefined;
  }

  groupChat(chatId: string): Chat | undefined {
    const chat = this.#chatId(chatId);
    return chat === undefined ? undefined : this.#chatOf(chatGraph(chat), chatId, chat);
  }

  setSettings(settings: Settings): void {
    const old = this.snapshot().settings;
    this.#store.saveSettings(settings);
    this.#platform.setStayConnected(settings.stayConnected);
    if (networkChanged(old, settings)) {
      this.#save();
      this.#calls[Symbol.dispose]();
      this.#tox[Symbol.dispose]();
      this.#offline();
      this.#tox = this.#start(settings);
      this.#calls = this.#callsOf(this.#tox);
    }
    this.#fetchBlobs([]);
    this.#update();
  }

  onScreen(): void {
    for (const chat of this.#chats.values()) {
      this.shown(chat);
    }
  }

  setName(name: string): void {
    this.#wish({ type: "account" }, { type: "name", name });
  }

  setStatusMessage(message: string): void {
    this.#wish({ type: "account" }, { type: "statusMessage", message });
  }

  setStatus(status: UserStatus): void {
    this.#wish({ type: "account" }, { type: "status", status: SYNC_STATUSES[status] });
  }

  savedata(): null {
    // Linked profiles don't have the account secret key. We cannot export savedata here.
    return null;
  }

  setAvatar(png: Uint8Array | null): void {
    let blob: BlobId | null = null;
    if (png !== null) {
      // Stage the PNG in a temporary file so the blob store can hash and store it for the home.
      const path = `${this.#platform.dir}/avatar.png`;
      const handle = this.#platform.files.openWrite(path);
      this.#platform.files.write(handle, 0, png);
      this.#platform.files.close(handle);
      blob = this.#blobs.keep(path).blob;
      this.#platform.files.remove(path);
    }
    this.#wish({ type: "account" }, { type: "avatar", blob });
  }

  addFriend(address: Uint8Array, message: string): void {
    const view = new DataView(address.buffer, address.byteOffset, address.byteLength);
    this.#author(this.#accountGraph, {
      type: "wantFriend",
      pk: publicKey(address.subarray(0, 32)),
      requestMessage: message,
      nospam: view.getUint32(32),
    });
  }

  accept(key: string): void {
    this.#author(this.#accountGraph, {
      type: "wantFriend",
      pk: keyOf(key),
      requestMessage: null,
      nospam: null,
    });
  }

  decline(key: string): void {
    this.#author(this.#accountGraph, { type: "unwantFriend", pk: keyOf(key) });
  }

  setNickname(key: string, nickname: string): void {
    this.#store.setNickname(key, nickname);
    this.#update();
  }

  setHideAfterZero(key: string, hide: boolean): void {
    this.#store.setHideAfterZero(key, hide);
    this.#update();
  }

  setMute(key: string, mute: Mute | null): void {
    const graph = this.#graphOf(key);
    if (graph === undefined) {
      return;
    }
    const scope = { type: "conversation", graph } as const;
    if (mute === null) {
      this.#author(this.#accountGraph, { type: "clearSetting", scope, kind: MUTE_KIND });
    } else {
      const setting = { type: "mute", until: mute.until, mentions: mute.mentions } as const;
      const kept = this.#state.settings.get(`1${graph}`)?.get(MUTE_KIND)?.setting;
      this.#author(this.#accountGraph, {
        type: "setting",
        scope,
        setting: kept === undefined ? new Kept(setting) : kept.with(setting),
      });
    }
  }

  remove(key: string): void {
    this.decline(key);
  }

  /** No-op: new devices can only be paired on the home profile. */
  addDevice(): void {}

  removeDevice(key: string): void {
    this.#author(this.#accountGraph, { type: "deviceGone", pk: keyOf(key) });
  }

  join(invite: Invite, password = ""): void {
    this.#author(this.#accountGraph, {
      type: "answerInvite",
      invite: invite.data.toLowerCase() as EventId,
      join: true,
      password: password === "" ? null : password,
    });
  }

  declineInvite(invite: Invite): void {
    this.#author(this.#accountGraph, {
      type: "answerInvite",
      invite: invite.data.toLowerCase() as EventId,
      join: false,
      password: null,
    });
  }

  createGroup(kind: "group" | "conference", name: string, privacy: "public" | "private"): void {
    this.#author(this.#accountGraph, {
      type: "newChat",
      kind,
      name: name.trim(),
      privacy: kind === "group" ? privacy : "public",
    });
  }

  joinGroup(chatId: string, password: string): void {
    this.#author(this.#accountGraph, {
      type: "joinChat",
      chatId: fromHex(chatId),
      password: password === "" ? null : password,
    });
  }

  invite(chatId: string, friend: string): void {
    const chat = this.#chatId(chatId);
    if (chat !== undefined) {
      this.#author(this.#accountGraph, { type: "inviteToChat", chat, friend: keyOf(friend) });
    }
  }

  setGroupName(chatId: string, name: string): void {
    this.#chatWish(chatId, { type: "selfName", name });
  }

  setTopic(chatId: string, topic: string): void {
    const chat = this.#chatId(chatId);
    // For conferences, this updates the title (`name` fact) instead of a group topic.
    this.#chatWish(
      chatId,
      chat?.kind === "conference" ? { type: "name", name: topic } : { type: "topic", topic }
    );
  }

  setTopicLock(chatId: string, locked: boolean): void {
    this.#chatWish(chatId, { type: "topicLock", locked });
  }

  setPrivacy(chatId: string, privacy: "public" | "private"): void {
    this.#chatWish(chatId, { type: "privacy", privacy });
  }

  setPassword(chatId: string, password: string): void {
    this.#chatWish(chatId, { type: "password", password });
  }

  setPeerLimit(chatId: string, limit: number): void {
    this.#chatWish(chatId, { type: "peerLimit", limit });
  }

  setRole(chatId: string, peer: string, role: Role): void {
    this.#peerWish(chatId, peer, { type: "role", role: role satisfies SyncRole });
  }

  kick(chatId: string, peer: string): void {
    this.#peerWish(chatId, peer, { type: "present", present: false });
  }

  setIgnored(chatId: string, peer: string, ignored: boolean): void {
    const keys = this.#store.ignored(chatId).filter((k) => k !== peer);
    this.#store.setIgnored(chatId, ignored ? [...keys, peer] : keys);
    const chat = this.#chatId(chatId);
    if (chat !== undefined) {
      this.#summaries.delete(chatGraph(chat));
      this.#chats.get(chatGraph(chat))?.refresh();
    }
    this.#update();
  }

  leave(chatId: string): void {
    this.#chatWish(chatId, { type: "joined", joined: false });
  }

  placeCall(key: string, video: boolean): void {
    void this.#connect(keyOf(key), false, video);
  }

  answerCall(video: boolean): void {
    if (this.#ringing !== null) {
      void this.#connect(this.#ringing, true, video);
    }
  }

  hangUp(): void {
    const call = this.#callState();
    if (call !== null && call.phase !== "elsewhere") {
      this.#send([{ type: "call", friend: keyOf(call.key), action: { type: "hangUp" } }]);
    }
    clearTimeout(this.#connecting);
    this.#calls.hangUp();
    this.#update();
  }

  setMicrophone(on: boolean): void {
    this.#calls.setMicrophone(on);
  }

  setCamera(on: boolean): void {
    void this.#calls.setCamera(on);
  }

  switchCamera(): void {
    this.#calls.switchCamera();
  }

  [Symbol.dispose](): void {
    this.#save();
    this.#disposed = true;
    this.#unheld();
    this.#bootstrapper?.[Symbol.dispose]();
    this.#calls[Symbol.dispose]();
    this.#blobs.stop();
    this.#outbox.clear();
    this.#tox[Symbol.dispose]();
  }

  // Helpers called by LinkedChat.

  draftOf(key: string): Draft {
    return this.#store.draft(key);
  }

  setDraft(key: string, draft: Draft): void {
    this.#store.setDraft(key, draft);
    this.#update();
  }

  /** Author an outgoing message event for the home to send to the chat. */
  send(chat: LinkedChat, text: string, action: boolean, to?: Recipient): void {
    const kind = action ? "action" : "normal";
    const message = MsgPack.utf8(text);
    const sender = this.#sender(chat);
    this.#author(
      chat.graph,
      to === undefined
        ? { type: "send", sender, message, kind }
        : { type: "sendPrivately", to: keyOf(to.key), sender, message, kind }
    );
  }

  /** Store outgoing files in the local blob cache and author file events for the home to send. */
  sendFiles(chat: LinkedChat, files: readonly Source[]): void {
    for (const source of files) {
      const { blob, size } = this.#blobs.keep(source.uri);
      this.#author(chat.graph, {
        type: "file",
        sender: this.#sender(chat),
        fileId: null,
        name: source.name,
        size,
        incoming: false,
        blob,
      });
    }
  }

  /** Accept or decline a pending file transfer, or fetch a completed file blob. */
  answerFile(id: EventId, accept: boolean): void {
    const e = this.#events.lookup(id);
    const c = e?.content;
    if (e === undefined || c?.type !== "file" || !c.incoming) {
      return;
    }
    const ended = this.#about(id).findLast((m) => m.type === "fileEnded");
    if (ended?.type === "fileEnded") {
      const blob = ended.blob ?? c.blob;
      if (accept && ended.ok && blob !== null) {
        this.#missing.delete(blob);
        this.#fetch(blob);
        this.#refresh(e.graph);
      }
      return;
    }
    this.#author(e.graph, { type: "fileAnswered", file: id, accepted: accept });
  }

  /** Update the read marker for a chat if both the app and the chat are currently visible. */
  shown(chat: LinkedChat): void {
    if (!chat.visible || !this.#platform.visible) {
      return;
    }
    this.#platform.cancel(chat.key);
    const top = newest(this.#replica.index, this.#events.headsOf(chat.graph));
    const read = this.#readMark(chat.graph);
    if (
      top !== null &&
      (read === undefined || top[0] > read[0] || (top[0] === read[0] && top[1] > read[1]))
    ) {
      const mark = { graph: chat.graph, rank: top[0], event: top[1] };
      this.#store.addReadMark(mark);
      const msgs = this.#replica.markRead(mark);
      if (msgs.length > 0) this.#send(msgs);
      this.#summaries.delete(chat.graph);
      this.#update();
    }
  }

  /** Ask the home for an older page of events for a chat. */
  older(chat: LinkedChat): void {
    this.#send(this.#replica.older(chat.graph));
  }

  /**
   * Build the most recent `limit` messages for a chat and whether older history
   * is available. This is used by `LinkedChat`.
   */
  page(chat: LinkedChat, limit: number): ChatState {
    const shown = this.#messages(chat.graph, chat.chat);
    return {
      messages: shown.slice(Math.max(0, shown.length - limit)),
      older: shown.length > limit || this.#replica.index.frontier(chat.graph).length > 0,
    };
  }

  // Tox.

  #start(settings: Settings): Tox {
    const profile = this.#store.profile;
    const tox = this.#network.open({
      ...toxOptions(settings),
      ...(profile === undefined ? {} : { savedataType: "TOX_SAVE", savedataData: profile }),
    });
    this.#bootstrapper?.[Symbol.dispose]();
    this.#bootstrapper = new Bootstrapper(() => this.#network.bootstrap(tox, settings.nodes));
    this.#home = tox.friendList[0];
    if (this.#home === undefined) {
      if (this.#link.code === null) {
        throw new Error("a linked profile without its home");
      }
      // Send the single-use pairing code to the home.
      this.#home = tox.friendAdd(fromHex(this.#link.home), `pair:${this.#link.code}`);
    }
    // Set the name displayed in the home device list.
    tox.setName(`${this.#platform.deviceName} (${APP})`);
    this.#store.saveProfile(tox.savedata);
    void this.#run(tox);
    return tox;
  }

  async #run(tox: Tox): Promise<void> {
    for await (const event of tox.events()) {
      // Ignore events from a stale or disposed Tox instance.
      if (tox !== this.#tox || this.#disposed) {
        return;
      }
      this.#handle(event);
    }
  }

  #handle(event: ToxEvent): void {
    switch (event.type) {
      case "SELF_CONNECTION_STATUS":
        this.#bootstrapper?.connection(event.connectionStatus);
        if (event.connectionStatus !== "NONE") {
          this.#startup.step("Tox online");
        }
        this.#update();
        // Persist savedata so cached DHT nodes can speed up the next startup.
        this.#saveSoon();
        break;
      case "FRIEND_CONNECTION_STATUS":
        if (event.friend.number === this.#home?.number) {
          if (event.connectionStatus === "NONE") {
            this.#offline();
            this.#update();
          } else {
            this.#startup.step("home online");
            this.#send([HELLO]);
          }
        }
        break;
      case "FRIEND_LOSSLESS_PACKET":
        if (event.friend.number === this.#home?.number) {
          this.#received(event.data);
        }
        break;
      case "FILE_RECV":
        if (!this.#blobs.offered(event.file, event.kind, Number(event.fileSize))) {
          event.file.control("CANCEL");
        }
        break;
      case "FILE_RECV_CHUNK": {
        const ended = this.#blobs.chunk(event.file, Number(event.position), event.data);
        if (ended !== null) {
          if (!ended.ok) {
            this.#missing.add(ended.blob);
          }
          this.#refreshAll();
        }
        break;
      }
      case "FILE_CHUNK_REQUEST":
        this.#blobs.request(event.file, Number(event.position), event.length);
        break;
      case "FILE_RECV_CONTROL":
        if (event.control === "CANCEL" && this.#blobs.cancelled(event.file) !== null) {
          this.#refreshAll();
        }
        break;
    }
  }

  /** Ask the home to place or answer a call with a friend and bridge audio/video to this device. */
  async #connect(friend: PublicKey, incoming: boolean, video: boolean): Promise<void> {
    if (!this.#replica.inSession || !(await this.#calls.expect(keyHex(friend), incoming, video))) {
      return;
    }
    this.#platform.cancel(CALL_TAG);
    this.#send([{ type: "call", friend, action: { type: "connect", video } }]);
    clearTimeout(this.#connecting);
    this.#connecting = setTimeout(() => {
      const call = this.#calls.call;
      if (call !== null && call.phase !== "active") {
        this.hangUp();
      }
    }, CONNECT_MS);
  }

  #callsOf(tox: Tox): AVCalls {
    const calls = new AVCalls(
      tox,
      this.#platform.media,
      () => this.#home,
      // Reject incoming calls because the home initiates device calls.
      () => false,
      () => {}
    );
    calls.state.subscribe(() => {
      if (calls === this.#calls) {
        if (calls.call?.phase === "active") {
          clearTimeout(this.#connecting);
        }
        this.#update();
      }
    });
    return calls;
  }

  /**
   * Compute the call state for the UI. A local call is preferred over a
   * ringing home call or a call active on another device.
   */
  #callState(): CallState | null {
    const ours = this.#calls.call;
    if (ours !== null) {
      return ours;
    }
    for (const pk of this.#friendKeys()) {
      const state = valueOf(this.#live({ type: "friend", pk }), "call")?.state;
      if (state === undefined || state.type === "none") {
        continue;
      }
      return {
        key: keyHex(pk),
        incoming: true,
        video: state.type === "ringing" && state.video,
        phase: state.type === "ringing" ? "ringing" : "elsewhere",
        since: 0,
        microphone: true,
        camera: false,
        front: true,
        theirVideo: false,
      };
    }
    return null;
  }

  /** Start or stop the local ringtone based on whether a call is ringing at the home. */
  #ring(call: CallState | null): void {
    const ringing = call?.phase === "ringing" ? keyOf(call.key) : null;
    if (ringing === this.#ringing) {
      return;
    }
    this.#ringing = ringing;
    if (ringing === null || call === null) {
      this.#platform.cancel(CALL_TAG);
    } else {
      const name = valueOf(this.#kept({ type: "friend", pk: ringing }), "name")?.name ?? "";
      this.#platform.ring(
        CALL_TAG,
        this.#store.nickname(call.key) || name || call.key.slice(0, 12),
        call.video
      );
    }
  }

  #offline(): void {
    this.#replica.offline();
    this.#blobs.stop();
    this.#incoming = new Frame.Reassembler();
    this.#outbox.clear();
  }

  #received(packet: Uint8Array): void {
    let message: SessionMessage | null;
    try {
      const bytes = this.#incoming.push(packet);
      message = bytes === null ? null : decodeMessage(bytes);
    } catch (e) {
      if (e instanceof DecodeError) {
        return;
      }
      throw e;
    }
    if (message === null) {
      return;
    }
    if (message.type === "wantBlob") {
      if (this.#home === undefined || !this.#blobs.serve(this.#home, message.blob)) {
        this.#send([{ type: "noBlob", blob: message.blob }]);
      }
      return;
    }
    if (message.type === "noBlob") {
      this.#blobs.notThere(message.blob);
      this.#missing.add(message.blob);
      this.#refreshAll();
      return;
    }
    const wasInSession = this.#replica.inSession;
    this.#send(this.#replica.received(message));
    if (message.type === "hello" && this.#replica.inSession && this.#link.code !== null) {
      this.#link = { ...this.#link, code: null };
      this.#store.saveLink(this.#link);
    }
    this.#took();
    this.#describe();
    if (!wasInSession && this.#replica.inSession) {
      this.#startup.step("in session with the home");
      this.#fetchBlobs([]);
    }
    // Live facts and Read marks do not add graph events, so trigger a UI update explicitly.
    if (message.type === "read") {
      for (const mark of message.marks) {
        this.#store.addReadMark(mark);
        this.#summaries.delete(mark.graph);
      }
    }
    if (message.type === "facts" || message.type === "hello" || message.type === "read") {
      this.#update();
    }
  }

  #send(messages: readonly SessionMessage[]): void {
    for (const message of messages) {
      if (this.#home !== undefined && !this.#disposed) {
        this.#outbox.send(this.#home, Frame.frames(encodeMessage(message)));
      }
    }
  }

  // Blobs.

  /** Request a blob if we are in a home session and not currently fetching it. */
  #fetch(blob: BlobId): void {
    if (this.#replica.inSession && this.#blobs.want(blob)) {
      this.#send([{ type: "wantBlob", blob }]);
    }
  }

  /**
   * Auto-accept and fetch incoming files according to the current settings
   * (files within the auto-accept size limit, or explicitly accepted on this
   * device). If `added` is empty, all known incoming files are scanned.
   */
  #fetchBlobs(added: readonly Added[]): void {
    if (!this.#replica.inSession) {
      return;
    }
    const limit = this.#store.settings.acceptFiles;
    const files = new Set<EventId>();
    const all = added.length === 0;
    for (const { id, event } of all ? this.#allFiles() : added) {
      const c = event.content;
      if (c.type === "file") {
        files.add(id);
      } else if (c.type === "fileEnded" || c.type === "fileAnswered") {
        files.add(c.file);
      }
    }
    const friendChats = new Set(this.#friendKeys().map((pk) => friendGraph(this.#account, pk)));
    for (const id of files) {
      const e = this.#events.lookup(id);
      const c = e?.content;
      if (e === undefined || c?.type !== "file" || !c.incoming) {
        continue;
      }
      const about = this.#aboutEvents(id);
      const ended = about.findLast((a) => a.content.type === "fileEnded")?.content;
      const answer = about.findLast((a) => a.content.type === "fileAnswered");
      const ours =
        answer?.author === this.#replica.device && answer.content.type === "fileAnswered";
      const wanted = c.size <= limit || (ours && answer.content.accepted);
      if (ended?.type === "fileEnded") {
        const blob = ended.blob ?? c.blob;
        if (ended.ok && blob !== null && wanted) {
          this.#fetch(blob);
        }
      } else if (answer === undefined && c.size <= limit && friendChats.has(e.graph)) {
        // Let the home accept the file first. File answers are only valid in friend chats.
        this.#author(e.graph, { type: "fileAnswered", file: id, accepted: true });
      }
    }
  }

  *#allFiles(): Generator<Added> {
    for (const pk of this.#friendKeys()) {
      for (const [id, event] of this.#events.byRank(friendGraph(this.#account, pk))) {
        if (event.content.type === "file") {
          yield { id, event, bytes: new Uint8Array() };
        }
      }
    }
  }

  // Events.

  /**
   * Create and persist a local event. If we have an active home session, also
   * send the resulting messages.
   */
  #author(graph: GraphId, content: Content): void {
    const { messages } = this.#replica.author(graph, Date.now(), content);
    this.#took();
    this.#send(messages);
  }

  /**
   * Publish updated device metadata to the account graph if it has changed.
   * We wait until the account graph has at least one head so this event does
   * not create a disconnected root.
   */
  #describe(): void {
    this.#hold();
    const info = deviceInfo(this.#platform);
    const device = this.#replica.device;
    if (
      this.#replica.inSession &&
      this.#replica.index.headsOf(this.#accountGraph).length > 0 &&
      !says(this.#state.deviceInfos.get(device), info)
    ) {
      this.#author(this.#accountGraph, { type: "deviceInfo", device, ...info });
    }
  }

  /** Register this linked account in the platform holdings list. */
  #hold(): void {
    this.#platform.holdings.hold({
      account: this.#account,
      name: valueOf(this.#kept({ type: "account" }), "name")?.name ?? "",
      home: false,
    });
  }

  #wish(subject: Subject, value: Value): void {
    this.#author(this.#accountGraph, { type: "wish", subject, value });
  }

  #chatWish(chatId: string, value: Value): void {
    const chat = this.#chatId(chatId);
    if (chat !== undefined) {
      this.#wish({ type: "chat", chat }, value);
    }
  }

  #peerWish(chatId: string, peer: string, value: Value): void {
    const chat = this.#chatId(chatId);
    if (chat !== undefined) {
      this.#wish({ type: "peer", chat, pk: keyOf(peer) }, value);
    }
  }

  /**
   * Persist newly received events, update folded account state, notify the
   * user, and refresh open chats.
   */
  #took(): void {
    const index = this.#replica.index;
    const added = index.added();
    index.withoutAdded();
    if (added.length === 0) {
      return;
    }
    for (const { id, bytes } of added) {
      this.#store.addEvent(id, bytes);
    }
    const mine = added
      .filter((a) => a.event.graph === this.#accountGraph)
      .sort((a, b) => a.event.rank - b.event.rank || compare(a.id, b.id));
    const top = this.#folded;
    if (
      mine.every(
        (a) => top === null || a.event.rank > top[0] || (a.event.rank === top[0] && a.id > top[1])
      )
    ) {
      for (const a of mine) {
        this.#fold(a.id, a.event);
      }
    } else {
      this.#refold();
    }
    this.#notify(added);
    const graphs = new Set(added.map((a) => a.event.graph));
    for (const { event } of added) {
      this.#summaries.delete(event.content.type === "readUpTo" ? event.content.graph : event.graph);
    }
    for (const chat of this.#chats.values()) {
      if (graphs.has(chat.graph) || graphs.has(this.#accountGraph)) {
        chat.refresh();
      }
      this.shown(chat);
    }
    this.#fetchBlobs(added);
    this.#update();
  }

  #refold(): void {
    this.#summaries.clear();
    this.#state = new AccountState();
    this.#requested.clear();
    this.#folded = null;
    for (const [i, e] of this.#events.byRank(this.#accountGraph)) {
      this.#fold(i, e);
    }
  }

  #fold(i: EventId, e: Event): void {
    this.#state.apply(i, e.content);
    if (e.content.type === "friendRequest") {
      this.#requested.set(e.content.pk, e.time);
    }
    this.#folded = [e.rank, i];
  }

  /**
   * Show notifications for newly received unread messages, unless the chat is
   * visible on screen or muted.
   */
  #notify(added: readonly Added[]): void {
    for (const { event } of added) {
      const c = event.content;
      if (!theirs(c) || event.author === this.#replica.device || !this.#unseen(event)) {
        continue;
      }
      const shown = this.#shownChat(event.graph);
      if (
        shown === undefined ||
        (this.#platform.visible && this.#chats.get(event.graph)?.visible === true)
      ) {
        continue;
      }
      if (c.type !== "file" && this.#ignored(shown.chat, c.from)) {
        continue;
      }
      const text =
        c.type === "file"
          ? `📎 ${c.name}`
          : previewText(
              decode(c.message),
              c.kind === "action",
              shown.chat === null && this.#store.hideAfterZero(shown.key)
            );
      const mentioned =
        c.type === "receivedPrivately" ||
        (shown.chat !== null && mentions(text, this.#selfName(shown.chat)));
      if (this.#muted(event.graph, mentioned)) {
        continue;
      }
      const from =
        shown.chat === null || c.type === "file"
          ? ""
          : c.type === "receivedPrivately"
            ? `${c.sender} (private): `
            : `${c.sender}: `;
      this.#platform.notify(shown.key, shown.title, from + text);
    }
  }

  /** Highest known read mark for `graph` (from both legacy `readUpTo` and live `read`). */
  #readMark(graph: GraphId): readonly [number, EventId] | undefined {
    const legacy = this.#state.read.get(graph);
    const live = this.#replica.readMarks.get(graph);
    if (legacy === undefined) return live;
    if (live === undefined) return legacy;
    return live[0] > legacy[0] || (live[0] === legacy[0] && live[1] > legacy[1]) ? live : legacy;
  }

  /** Return true when an event is unread and occurred after linking. */
  #unseen(e: Event): boolean {
    const read = this.#readMark(e.graph);
    return e.time >= this.#link.since && (read === undefined || e.rank > read[0]);
  }

  #mute(graph: GraphId): Mute | null {
    const value = this.#state.settings.get(`1${graph}`)?.get(MUTE_KIND)?.setting.value;
    return value?.type === "mute" ? { until: value.until, mentions: value.mentions } : null;
  }

  #muted(graph: GraphId, mentioned: boolean): boolean {
    const mute = this.#mute(graph);
    return muted(mute, Date.now()) && !(mute?.mentions === true && mentioned);
  }

  /** Resolve the UI key, display title, and chat ID for a friend or joined group graph. */
  #shownChat(graph: GraphId): { key: string; title: string; chat: ChatId | null } | undefined {
    for (const pk of this.#friendKeys()) {
      if (friendGraph(this.#account, pk) === graph) {
        const name = valueOf(this.#kept({ type: "friend", pk }), "name")?.name ?? "";
        return {
          key: keyHex(pk),
          title: this.#store.nickname(keyHex(pk)) || name || keyHex(pk).slice(0, 12),
          chat: null,
        };
      }
    }
    for (const chat of this.#joinedChats()) {
      if (chatGraph(chat) === graph) {
        const name = valueOf(this.#kept({ type: "chat", chat }), "name")?.name ?? "";
        return {
          key: chat.id.toUpperCase(),
          title: name || (chat.kind === "conference" ? "Conference" : "Group"),
          chat,
        };
      }
    }
    return undefined;
  }

  #graphOf(key: string): GraphId | undefined {
    const pk = keyOf(key);
    if (this.#friendKeys().includes(pk)) {
      return friendGraph(this.#account, pk);
    }
    const chat = this.#chatId(key);
    return chat === undefined ? undefined : chatGraph(chat);
  }

  #chatId(key: string): ChatId | undefined {
    const id = key.toLowerCase();
    return this.#joinedChats().find((c) => c.id === id);
  }

  #ignored(chat: ChatId | null, from: PublicKey | null): boolean {
    return (
      chat !== null &&
      from !== null &&
      this.#store.ignored(chat.id.toUpperCase()).includes(keyHex(from))
    );
  }

  // UI state.

  #kept(subject: Subject): Value[] {
    return this.#state.facts.of(subject);
  }

  #live(subject: Subject): Value[] {
    return this.#replica.live.of(subject);
  }

  /** Get the public keys of wanted friends (excluding linked devices and the account itself). */
  #friendKeys(): PublicKey[] {
    return [...this.#state.friends]
      .filter(([pk, f]) => f.wanted && pk !== this.#account && !this.#state.devices.has(pk))
      .map(([pk]) => pk);
  }

  #joinedChats(): ChatId[] {
    return this.#state.joinedChats;
  }

  #chatOf(graph: GraphId, key: string, chatId: ChatId | null): LinkedChat {
    let chat = this.#chats.get(graph);
    if (chat === undefined) {
      chat = new LinkedChat(this, graph, key, chatId);
      this.#chats.set(graph, chat);
    }
    return chat;
  }

  #selfName(chat: ChatId): string {
    return (
      valueOf(this.#kept({ type: "chat", chat }), "selfName")?.name ??
      valueOf(this.#kept({ type: "account" }), "name")?.name ??
      ""
    );
  }

  /** Get our display name for a chat (group nickname for groups, or account name for friends). */
  #sender(chat: LinkedChat): string {
    return chat.chat === null
      ? (valueOf(this.#kept({ type: "account" }), "name")?.name ?? "")
      : this.#selfName(chat.chat);
  }

  /** Get the payloads of all follow-up events referencing `id` (in rank order). */
  #about(id: EventId): Content[] {
    return this.#aboutEvents(id).map((e) => e.content);
  }

  #aboutEvents(id: EventId): Event[] {
    const e = this.#events.lookup(id);
    if (e === undefined) {
      return [];
    }
    return this.#events
      .byRank(e.graph)
      .filter(([, a]) => refersTo(a.content) === id)
      .map(([, a]) => a);
  }

  /** Build the list of UI messages for a chat graph in display order. */
  #messages(graph: GraphId, chat: ChatId | null): Message[] {
    const events = this.#events.displayOrder(graph);
    const about = new Map<EventId, Event[]>();
    for (const [, e] of events) {
      const target = refersTo(e.content);
      if (target !== null) {
        about.set(target, [...(about.get(target) ?? []), e]);
      }
    }
    return events.flatMap(([i, e]) => {
      const c = e.content;
      if (
        (c.type === "received" || c.type === "receivedPrivately") &&
        this.#ignored(chat, c.from)
      ) {
        return [];
      }
      const message = this.#message({ id: i, about, chat }, e);
      return message === undefined ? [] : [message];
    });
  }

  #message(at: { id: EventId; about: About; chat: ChatId | null }, e: Event): Message | undefined {
    const marks = (at.about.get(at.id) ?? []).map((a) => a.content);
    const receipts = at.chat === null;
    const refusal = marks.findLast((c) => c.type === "refused");
    const refused = refusal?.type === "refused" ? refusal.reason : undefined;
    const failed = refused === undefined ? {} : { failed: refused };
    const id = at.id;
    let number = this.#numbers.get(id);
    if (number === undefined) {
      number = this.#numbers.size;
      this.#numbers.set(id, number);
    }
    const base = { id, index: number, time: e.time };
    const c = e.content;
    switch (c.type) {
      case "received":
      case "receivedPrivately":
        return {
          ...base,
          outgoing: false,
          action: c.kind === "action",
          text: decode(c.message),
          delivered: true,
          ...(receipts ? {} : { author: c.sender }),
          ...(c.from === null ? {} : { authorKey: keyHex(c.from) }),
          ...(c.type === "receivedPrivately" ? { private: true } : {}),
        };
      case "send":
      case "sendPrivately": {
        const sent = marks.some((m) => m.type === "sent");
        const to =
          c.type === "sendPrivately" && at.chat !== null
            ? { to: { key: keyHex(c.to), name: this.#peerName(at.chat, c.to) } }
            : {};
        return {
          ...base,
          outgoing: true,
          action: c.kind === "action",
          text: decode(c.message),
          // There are no delivery receipts in groups. We just treat a sent message as delivered.
          delivered: receipts ? marks.some((m) => m.type === "delivered") : sent,
          sent,
          ...failed,
          ...(c.type === "sendPrivately" ? { private: true } : {}),
          ...to,
        };
      }
      case "file": {
        const ended = marks.findLast((m) => m.type === "fileEnded");
        const ok = ended?.type === "fileEnded" && ended.ok;
        const lost = !c.incoming && ended !== undefined && !ok;
        return {
          ...base,
          outgoing: !c.incoming,
          action: false,
          text: c.name,
          file: this.#fileOf(c, marks, refused !== undefined),
          delivered: c.incoming || ok,
          ...(lost && refused === undefined ? { failed: "" } : failed),
          ...(receipts || !c.incoming ? {} : { author: c.sender }),
        };
      }
      case "callStarted": {
        const ended = marks.findLast((m) => m.type === "callEnded");
        const outcome =
          ended?.type !== "callEnded"
            ? "missed"
            : ended.duration !== null
              ? "answered"
              : ended.declined
                ? "declined"
                : "missed";
        return {
          ...base,
          outgoing: !c.incoming,
          action: false,
          text: "",
          delivered: true,
          call: {
            video: c.video,
            outcome,
            seconds: ended?.type === "callEnded" ? Math.round((ended.duration ?? 0) / 1000) : 0,
          },
        };
      }
      default:
        return undefined;
    }
  }

  /**
   * Compute the UI state of a file transfer using its follow-up events and
   * local blob availability.
   */
  #fileOf(c: Extract<Content, { type: "file" }>, marks: Content[], refused: boolean): FileInfo {
    const ended = marks.findLast((m) => m.type === "fileEnded");
    const answered = marks.findLast((m) => m.type === "fileAnswered");
    const blob = (ended?.type === "fileEnded" ? ended.blob : null) ?? c.blob;
    const fetching = blob === null ? null : this.#blobs.progress(blob);
    const here = blob !== null && this.#blobs.here(blob);
    let state: FileInfo["state"];
    if (refused || (!c.incoming && ended?.type === "fileEnded" && !ended.ok)) {
      state = "stopped";
    } else if (!c.incoming) {
      // Outgoing files are local from the start, but this transfer is not done
      // until the home finishes sending.
      state = ended !== undefined ? "done" : "going";
    } else if (here) {
      state = "done";
    } else if (
      (ended?.type === "fileEnded" && !ended.ok) ||
      (answered?.type === "fileAnswered" && !answered.accepted)
    ) {
      state = "stopped";
    } else if (fetching !== null) {
      state = "going";
    } else if (blob !== null && this.#missing.has(blob)) {
      state = "stopped";
    } else if (ended !== undefined) {
      // The home has finished receiving the file, so we can offer to fetch it on demand.
      state = "offered";
    } else if (answered?.type === "fileAnswered" && answered.accepted) {
      state = "going";
    } else {
      state = "offered";
    }
    return {
      size: c.size,
      state,
      done: state === "done" ? c.size : (fetching ?? 0),
      ...(blob !== null && (here || !c.incoming) ? { path: this.#blobs.path(blob) } : {}),
    };
  }

  /**
   * Get the local path of an avatar blob. If it is not cached locally, we
   * request it via `#fetch`.
   */
  #avatar(subject: Subject): string | undefined {
    const blob = valueOf(this.#kept(subject), "avatar")?.blob ?? null;
    if (blob === null) {
      return undefined;
    }
    if (this.#blobs.here(blob)) {
      return this.#blobs.path(blob);
    }
    this.#fetch(blob);
    return undefined;
  }

  /**
   * Build the device list for the UI. Online status for other devices is only
   * known while connected to the home.
   */
  #devices(): Device[] {
    return [...this.#state.devices]
      .map(([pk, name]) => {
        const self = pk === this.#replica.device;
        const home = pk === this.#account;
        const live = this.#live({ type: "friend", pk });
        const connection = valueOf(live, "connection")?.connection;
        return {
          key: keyHex(pk),
          name,
          self,
          home,
          online: self
            ? true
            : !this.#replica.inSession
              ? null
              : home || (connection !== undefined && connection !== "none"),
          info: this.#state.deviceInfos.get(pk) ?? null,
          lastOnline: valueOf(live, "lastOnline")?.time ?? null,
        };
      })
      .sort((a, b) => Number(b.home) - Number(a.home) || a.name.localeCompare(b.name));
  }

  #peerName(chat: ChatId, pk: PublicKey): string {
    return valueOf(this.#live({ type: "peer", chat, pk }), "name")?.name ?? keyHex(pk).slice(0, 8);
  }

  #summary(graph: GraphId, chat: ChatId | null): { last: Message | undefined; unread: number } {
    let summary = this.#summaries.get(graph);
    if (summary === undefined) {
      summary = { last: this.#messages(graph, chat).at(-1), unread: this.#unread(graph, chat) };
      this.#summaries.set(graph, summary);
    }
    return summary;
  }

  #chatSummary(key: string, graph: GraphId, chat: ChatId | null): Summary {
    return {
      ...this.#summary(graph, chat),
      draft: this.#store.draft(key),
      mute: this.#mute(graph),
    };
  }

  /**
   * Count unread incoming messages in a chat graph since the read marker
   * (ignoring messages before linking).
   */
  #unread(graph: GraphId, chat: ChatId | null): number {
    let count = 0;
    for (const [, e] of this.#events.byRank(graph)) {
      const c = e.content;
      if (
        theirs(c) &&
        e.author !== this.#replica.device &&
        this.#unseen(e) &&
        !(c.type !== "file" && this.#ignored(chat, c.from))
      ) {
        count++;
      }
    }
    return count;
  }

  /** Invalidate cached summary state and refresh a chat view (e.g. after a file state change). */
  #refresh(graph: GraphId): void {
    this.#summaries.delete(graph);
    this.#chats.get(graph)?.refresh();
    this.#update();
  }

  #refreshAll(): void {
    for (const chat of this.#chats.values()) {
      chat.refresh();
    }
    this.#summaries.clear();
    this.#update();
  }

  #contact(pk: PublicKey): Contact {
    const subject: Subject = { type: "friend", pk };
    const status = valueOf(this.#live(subject), "status")?.status;
    const key = keyHex(pk);
    return {
      publicKey: key,
      name: valueOf(this.#kept(subject), "name")?.name ?? "",
      nickname: this.#store.nickname(key),
      statusMessage: valueOf(this.#kept(subject), "statusMessage")?.message ?? "",
      status: status === undefined ? "NONE" : STATUSES[status]!,
      connection: CONNECTIONS[valueOf(this.#live(subject), "connection")?.connection ?? "none"]!,
      typing: valueOf(this.#live(subject), "typing")?.typing ?? false,
      avatar: this.#avatar(subject),
      hideAfterZero: this.#store.hideAfterZero(key),
      ...this.#chatSummary(key, friendGraph(this.#account, pk), null),
    };
  }

  #group(chat: ChatId): GroupContact {
    const facts = this.#kept({ type: "chat", chat });
    const self = valueOf(facts, "selfKey")?.pk;
    const key = chat.id.toUpperCase();
    const ignored = new Set(this.#store.ignored(key));
    const peers: Peer[] = [];
    for (const [s, v] of this.#replica.live.all()) {
      if (
        s.type !== "peer" ||
        !sameChat(s.chat, chat) ||
        s.pk === self ||
        v.type !== "present" ||
        !v.present
      ) {
        continue;
      }
      const values = [...this.#live(s), ...this.#kept(s)];
      const status = valueOf(values, "status")?.status;
      peers.push({
        number: peers.length,
        publicKey: keyHex(s.pk),
        name: valueOf(values, "name")?.name ?? "",
        status: status === undefined ? "NONE" : STATUSES[status]!,
        role: valueOf(values, "role")?.role ?? "user",
        ignored: ignored.has(keyHex(s.pk)),
      });
    }
    const selfValues =
      self === undefined
        ? []
        : [
            ...this.#live({ type: "peer", chat, pk: self }),
            ...this.#kept({ type: "peer", chat, pk: self }),
          ];
    return {
      chatId: key,
      kind: chat.kind,
      name: valueOf(facts, "name")?.name ?? "",
      topic: valueOf(facts, "topic")?.topic ?? "",
      joined: this.#replica.inSession,
      peers,
      selfName: this.#selfName(chat),
      selfRole: valueOf([...facts, ...selfValues], "role")?.role ?? "user",
      privacy: valueOf(facts, "privacy")?.privacy ?? (chat.kind === "group" ? "public" : "private"),
      topicLock: valueOf(facts, "topicLock")?.locked ?? false,
      password: valueOf(facts, "password")?.password ?? "",
      peerLimit: valueOf(facts, "peerLimit")?.limit ?? 0,
      ...this.#chatSummary(key, chatGraph(chat), chat),
    };
  }

  #publish(): SessionState {
    const call = this.#callState();
    this.#ring(call);
    const account = this.#kept({ type: "account" });
    const address = valueOf(account, "address")?.address;
    const status = valueOf(account, "status")?.status;
    const connection = valueOf(this.#live({ type: "account" }), "connection")?.connection;
    const requests: Request[] = [...this.#state.friends].flatMap(([pk, f]) =>
      f.wanted || f.request === null
        ? []
        : [{ publicKey: keyHex(pk), message: f.request, time: this.#requested.get(pk) ?? 0 }]
    );
    const invites: Invite[] = [...this.#state.invites].flatMap(([i, v]) =>
      v.status.type !== "pending"
        ? []
        : [
            {
              kind: v.kind,
              friend: keyHex(v.from),
              groupName: v.name,
              data: i.toUpperCase(),
              time: this.#events.lookup(i)?.time ?? 0,
            },
          ]
    );
    return {
      address: address === undefined ? this.#link.home.toUpperCase() : toHex(address),
      name: valueOf(account, "name")?.name ?? "",
      statusMessage: valueOf(account, "statusMessage")?.message ?? "",
      status: status === undefined ? "NONE" : STATUSES[status]!,
      connection: !this.#replica.inSession ? "NONE" : CONNECTIONS[connection ?? "tcp"]!,
      avatar: this.#avatar({ type: "account" }),
      settings: this.#store.settings,
      contacts: this.#friendKeys()
        .map((pk) => this.#contact(pk))
        .sort((a, b) => compareLast(a, b) || title(a).localeCompare(title(b))),
      groups: this.#joinedChats()
        .map((c) => this.#group(c))
        .sort((a, b) => compareLast(a, b) || a.name.localeCompare(b.name)),
      requests,
      invites,
      linked: { ...this.#link, connected: this.#replica.inSession, devices: this.#devices() },
      home: null,
      call,
    };
  }

  #update(): void {
    this.#observable.set(this.#publish());
  }

  #save(): void {
    this.#store.saveProfile(this.#tox.savedata);
  }

  /**
   * Schedule a savedata write on the next tick. This coalesces bursts of Tox
   * events into one write.
   */
  #saveSoon(): void {
    if (this.#saving) {
      return;
    }
    this.#saving = true;
    setTimeout(() => {
      this.#saving = false;
      if (!this.#disposed) {
        this.#save();
      }
    }, 0);
  }
}
