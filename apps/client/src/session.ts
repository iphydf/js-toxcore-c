import {
  FileKind,
  FriendByPublicKeyError,
  ToxError,
  type Conference,
  type Friend,
  type Group,
  type GroupRole,
  type Tox,
  type ToxEvent,
  type UserStatus,
} from "js-toxcore-c";
import { publicKey } from "js-toxcore-c/sync";

import { Avatars } from "./avatars.ts";
import { AVCalls } from "./calls.ts";
import {
  ConferenceConversation,
  FriendConversation,
  GroupConversation,
  type Recorder,
} from "./conversations.ts";
import { fromHex, toHex } from "./hex.ts";
import { HomeSide, type HomeHost } from "./homeside.ts";
import {
  APP,
  CALL_TAG,
  compareLast,
  deviceInfo,
  Observable,
  title,
  type Chat,
  type Contact,
  type GroupContact,
  type Network,
  type Platform,
  type Role,
  type Session,
  type SessionState,
} from "./model.ts";
import { Blobs, blobPath } from "./blobs.ts";
import { Bootstrapper } from "./node.ts";
import { Outbox } from "./outbox.ts";
import { Stopwatch } from "./stopwatch.ts";
import { networkChanged, toxOptions } from "./store.ts";
import type { Invite, Mute, Request, Settings, Store } from "./store.ts";
import { decode } from "./text.ts";
import { toxAddress } from "./toxId.ts";

export * from "./model.ts";

const TOX_ROLES: Record<Role, GroupRole> = {
  founder: "FOUNDER",
  moderator: "MODERATOR",
  user: "USER",
  observer: "OBSERVER",
};

/** Size of a device pairing code (in bytes). */
const PAIRING_CODE_SIZE = 16;

/**
 * Run a Tox action on behalf of a linked device. If toxcore throws a
 * `ToxError`, we just return null, but any other error will still be rethrown.
 */
function tried<T>(request: () => T): T | null {
  try {
    return request();
  } catch (e) {
    if (e instanceof ToxError) {
      return null;
    }
    throw e;
  }
}

/** Fall back to a default name because toxcore rejects empty group nicknames. */
function nameOr(name: string): string {
  return name === "" ? "Tox User" : name;
}

/**
 * Local Tox session backed by a persistent `Store`. This drives the toxcore
 * event loop and exposes reactive `SessionState` updates to the UI. When
 * network settings change, we use `network` to recreate the Tox instance.
 */
export class LocalSession implements Session {
  readonly #network: Network;
  #bootstrapper: Bootstrapper | undefined;
  readonly #startup: Stopwatch;
  #tox: Tox;
  readonly #store: Store;
  readonly #platform: Platform;
  readonly #friends = new Map<string, FriendConversation>();
  readonly #groups = new Map<string, GroupConversation>();
  readonly #conferences = new Map<string, ConferenceConversation>();
  readonly #state: Observable<SessionState>;
  readonly #avatars: Avatars;
  #calls: AVCalls;
  /** Home sync coordinator. We create it once this profile becomes a home for linked devices. */
  #home: HomeSide | null = null;
  /** Outbound sync packet queues per linked device (keyed by hex public key). */
  readonly #outboxes = new Map<string, Outbox>();
  /** Active sync blob transfers per linked device (keyed by hex public key). */
  readonly #blobs = new Map<string, Blobs>();
  #saving = false;
  #disposed = false;
  readonly #unheld: () => void;

  constructor(store: Store, network: Network, platform: Platform) {
    this.#network = network;
    this.#store = store;
    this.#platform = platform;
    this.#startup = new Stopwatch("profile", (message) => platform.log(message));
    this.#avatars = new Avatars(store, platform.files, `${platform.dir}/avatars`, (key) =>
      this.#friends.get(key)?.update({ avatar: this.#avatars.path(key) })
    );
    platform.setStayConnected(store.settings.stayConnected);
    const tox = this.#start(store.settings);
    this.#tox = tox;
    this.#calls = this.#callsOf(tox);
    this.#startup.step("Tox started");
    if (store.hasEvents()) {
      this.#home = this.#homeSide();
    }
    for (const friend of tox.friendList) {
      if (this.#home?.isDevice(toHex(friend.publicKey)) !== true) {
        this.#addFriend(friend);
      }
    }
    for (const group of tox.groupList) {
      this.#addGroup(group);
    }
    for (const conference of tox.conferenceChatlist) {
      this.#addConference(conference);
    }
    this.#state = new Observable<SessionState>({
      address: toHex(tox.address),
      name: decode(tox.name),
      statusMessage: decode(tox.statusMessage),
      status: tox.status,
      connection: "NONE",
      avatar: this.#avatars.path(toHex(tox.publicKey)),
      settings: store.settings,
      contacts: this.#contacts(),
      groups: this.#groupContacts(),
      requests: store.requests,
      invites: store.invites,
      linked: null,
      home: this.#home?.state ?? null,
      call: null,
    });
    this.#startup.step("chats listed");
    this.#hold();
    // Re-announce our device metadata whenever the active account list changes.
    this.#unheld = platform.holdings.subscribe(() => this.#home?.reconcileSoon());
    // Persist a newly created profile immediately so we do not lose its Tox ID.
    this.#save();
  }

  readonly subscribe = (listener: () => void): (() => void) => this.#state.subscribe(listener);

  readonly snapshot = (): SessionState => this.#state.snapshot();

  chat(publicKey: string): Chat | undefined {
    return this.#friends.get(publicKey);
  }

  groupChat(chatId: string): Chat | undefined {
    return this.#groups.get(chatId) ?? this.#conferences.get(chatId);
  }

  setSettings(settings: Settings): void {
    const old = this.snapshot().settings;
    this.#store.saveSettings(settings);
    this.#platform.setStayConnected(settings.stayConnected);
    if (!networkChanged(old, settings)) {
      this.#update({ settings });
      return;
    }
    this.#save();
    for (const friend of this.#friends.values()) {
      friend.stop();
    }
    this.#calls[Symbol.dispose]();
    for (const outbox of this.#outboxes.values()) {
      outbox.clear();
    }
    this.#home?.disconnected();
    this.#tox[Symbol.dispose]();
    this.#tox = this.#start(settings);
    this.#calls = this.#callsOf(this.#tox);
    for (const friend of this.#tox.friendList) {
      this.#friends.get(toHex(friend.publicKey))?.rebind(friend);
    }
    for (const group of this.#tox.groupList) {
      this.#groups.get(toHex(group.chatId))?.rebind(group);
    }
    for (const conference of this.#tox.conferenceChatlist) {
      this.#conferences.get(toHex(conference.id))?.rebind(conference);
    }
    this.#update({ settings, connection: "NONE" });
  }

  onScreen(): void {
    for (const conversation of this.#all()) {
      conversation.shown();
    }
  }

  setName(name: string): void {
    this.#tox.setName(name);
    this.#update({ name });
    this.#save();
  }

  setStatusMessage(statusMessage: string): void {
    this.#tox.setStatusMessage(statusMessage);
    this.#update({ statusMessage });
    this.#save();
  }

  setStatus(status: UserStatus): void {
    this.#tox.setStatus(status);
    this.#update({ status });
    this.#save();
  }

  savedata(): Uint8Array {
    return this.#tox.savedata;
  }

  setAvatar(png: Uint8Array | null): void {
    const online = [...this.#friends.values()]
      .filter((f) => f.summary.connection !== "NONE")
      .map((f) => f.friend);
    this.#avatars.setOwn(this.#selfKey(), png, online);
    this.#update({ avatar: this.#avatars.path(this.#selfKey()) });
  }

  #selfKey(): string {
    return toHex(this.#tox.publicKey);
  }

  addFriend(address: Uint8Array, message: string): void {
    this.#befriend(this.#tox.friendAdd(address, message));
  }

  accept(publicKey: string): void {
    this.#befriend(this.#tox.friendAddNorequest(fromHex(publicKey)));
  }

  decline(publicKey: string): void {
    this.#setRequests(this.snapshot().requests.filter((r) => r.publicKey !== publicKey));
  }

  setNickname(publicKey: string, nickname: string): void {
    const conversation = this.#friends.get(publicKey);
    if (conversation === undefined) {
      return;
    }
    this.#store.setNickname(publicKey, nickname);
    conversation.update({ nickname });
  }

  setHideAfterZero(publicKey: string, hide: boolean): void {
    const conversation = this.#friends.get(publicKey);
    if (conversation !== undefined) {
      this.#store.setHideAfterZero(publicKey, hide);
      conversation.update({ hideAfterZero: hide });
    }
  }

  setMute(key: string, mute: Mute | null): void {
    (this.#friends.get(key) ?? this.#groups.get(key) ?? this.#conferences.get(key))?.setMute(mute);
  }

  remove(publicKey: string): void {
    const conversation = this.#friends.get(publicKey);
    if (conversation === undefined) {
      return;
    }
    conversation.friend.delete();
    this.#friends.delete(publicKey);
    this.#store.forget(publicKey);
    this.#update({ contacts: this.#contacts() });
    this.#save();
  }

  addDevice(): void {
    if (this.#home === null) {
      this.#home = this.#homeSide();
      this.#home.begin();
    }
    this.#home.pair(this.#platform.random(PAIRING_CODE_SIZE));
    this.#updateHome();
  }

  removeDevice(key: string): void {
    this.#home?.removeDevice(key);
    this.#forgetDevice(key);
  }

  join(invite: Invite, password = ""): void {
    const chat = this.#join(invite, password);
    this.#home?.answered(invite, true, chat);
  }

  /**
   * Accept a group or conference invite and return the resulting chat ID (in
   * hex), or null if the friend is missing.
   */
  #join(invite: Invite, password: string): string | null {
    const friend = this.#friends.get(invite.friend)?.friend;
    let chatId: string | null = null;
    if (friend !== undefined) {
      const data = fromHex(invite.data);
      chatId =
        invite.kind === "conference"
          ? this.#addConference(this.#tox.conferenceJoin(friend, data)).key
          : this.#addGroup(
              this.#tox.groupInviteAccept(friend, data, nameOr(this.snapshot().name), password)
            ).key;
      this.#update({ groups: this.#groupContacts() });
      this.#save();
    }
    this.#dropInvite(invite);
    return chatId;
  }

  declineInvite(invite: Invite): void {
    this.#dropInvite(invite);
    this.#home?.answered(invite, false, null);
  }

  #dropInvite(invite: Invite): void {
    this.#setInvites(this.snapshot().invites.filter((i) => i.data !== invite.data));
  }

  createGroup(kind: "group" | "conference", name: string, privacy: "public" | "private"): void {
    this.#create(kind, name, privacy);
  }

  /** Create a group or conference and return its hex-encoded chat ID. */
  #create(kind: "group" | "conference", name: string, privacy: "public" | "private"): string {
    let chatId: string;
    if (kind === "conference") {
      const conference = this.#tox.conferenceNew();
      if (name !== "") {
        conference.setTitle(name);
      }
      const conversation = this.#addConference(conference);
      conversation.connected();
      chatId = conversation.key;
    } else {
      const conversation = this.#addGroup(
        this.#tox.groupNew(
          privacy === "public" ? "PUBLIC" : "PRIVATE",
          name,
          nameOr(this.snapshot().name)
        )
      );
      // Toxcore does not send a self-join event to the founder. We mark it joined manually here.
      conversation.joined();
      chatId = conversation.key;
    }
    this.#update({ groups: this.#groupContacts() });
    this.#save();
    return chatId;
  }

  joinGroup(chatId: string, password: string): void {
    this.#joinGroup(chatId, password);
  }

  /** Join a public group and return its hex-encoded chat ID. */
  #joinGroup(chatId: string, password: string): string {
    const key = this.#addGroup(
      this.#tox.groupJoin(fromHex(chatId), nameOr(this.snapshot().name), password)
    ).key;
    this.#update({ groups: this.#groupContacts() });
    this.#save();
    return key;
  }

  invite(chatId: string, friend: string): void {
    const to = this.#friends.get(friend)?.friend;
    if (to === undefined) {
      return;
    }
    const group = this.#groups.get(chatId);
    if (group !== undefined) {
      group.group.inviteFriend(to);
    } else {
      this.#conferences.get(chatId)?.conference.invite(to);
    }
  }

  setGroupName(chatId: string, name: string): void {
    this.#groups.get(chatId)?.setSelfName(name);
    this.#save();
  }

  setTopic(chatId: string, topic: string): void {
    const group = this.#groups.get(chatId);
    if (group !== undefined) {
      group.group.setTopic(topic);
      group.update({ topic });
    } else {
      const conference = this.#conferences.get(chatId);
      conference?.conference.setTitle(topic);
      conference?.titleChanged();
    }
    this.#save();
  }

  setTopicLock(chatId: string, locked: boolean): void {
    this.#changeGroup(chatId, (g) => g.setTopicLock(locked ? "ENABLED" : "DISABLED"));
  }

  setPrivacy(chatId: string, privacy: "public" | "private"): void {
    this.#changeGroup(chatId, (g) =>
      g.setPrivacyState(privacy === "public" ? "PUBLIC" : "PRIVATE")
    );
  }

  setPassword(chatId: string, password: string): void {
    this.#changeGroup(chatId, (g) => g.setPassword(password));
  }

  setPeerLimit(chatId: string, limit: number): void {
    this.#changeGroup(chatId, (g) => g.setPeerLimit(limit));
  }

  setRole(chatId: string, peer: string, role: Role): void {
    const group = this.#groups.get(chatId);
    group?.peer(peer)?.setRole(TOX_ROLES[role]);
    group?.rolesChanged();
  }

  kick(chatId: string, peer: string): void {
    this.#groups.get(chatId)?.peer(peer)?.kick();
  }

  setIgnored(chatId: string, peer: string, ignored: boolean): void {
    const group = this.#groups.get(chatId);
    if (group === undefined) {
      return;
    }
    const keys = this.#store.ignored(chatId).filter((k) => k !== peer);
    this.#store.setIgnored(chatId, ignored ? [...keys, peer] : keys);
    const found = group.summary.peers.find((p) => p.publicKey === peer);
    if (found !== undefined) {
      group.group.peer(found.number).setIgnore(ignored);
      group.peerChanged(found.number, { ignored });
    }
  }

  leave(chatId: string): void {
    const group = this.#groups.get(chatId);
    const conference = this.#conferences.get(chatId);
    if (group !== undefined) {
      group.group.leave("");
      this.#groups.delete(chatId);
    } else if (conference !== undefined) {
      conference.conference.delete();
      this.#conferences.delete(chatId);
    } else {
      return;
    }
    this.#store.forget(chatId);
    this.#update({ groups: this.#groupContacts() });
    this.#save();
  }

  placeCall(publicKey: string, video: boolean): void {
    const friend = this.#friends.get(publicKey);
    if (friend !== undefined) {
      void this.#calls.place(publicKey, friend.friend, video);
    }
  }

  answerCall(video: boolean): void {
    const call = this.#calls.call;
    const friend = call === null ? undefined : this.#friends.get(call.key);
    if (friend !== undefined) {
      this.#platform.cancel(CALL_TAG);
      void this.#calls.answer(friend.friend, video);
    }
  }

  hangUp(): void {
    this.#calls.hangUp();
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

  #callsOf(tox: Tox): AVCalls {
    const calls = new AVCalls(
      tox,
      this.#platform.media,
      (key) => this.#friends.get(key)?.friend,
      (key, video) => {
        const friend = this.#friends.get(key);
        if (friend === undefined) {
          return false;
        }
        this.#platform.ring(CALL_TAG, title(friend.summary), video);
        return true;
      },
      (key, incoming, note) => {
        this.#platform.cancel(CALL_TAG);
        this.#friends.get(key)?.callEnded(incoming, note);
      }
    );
    calls.state.subscribe(() => {
      if (calls === this.#calls) {
        this.#update({ call: calls.call });
      }
    });
    return calls;
  }

  #changeGroup(chatId: string, change: (group: Group) => void): void {
    const group = this.#groups.get(chatId);
    if (group !== undefined) {
      change(group.group);
      group.settingsChanged();
      this.#save();
    }
  }

  #befriend(friend: Friend): void {
    const conversation = this.#addFriend(friend);
    const key = conversation.summary.publicKey;
    this.#setRequests(this.snapshot().requests.filter((r) => r.publicKey !== key));
    this.#update({ contacts: this.#contacts() });
    this.#save();
  }

  #addFriend(friend: Friend): FriendConversation {
    const conversation = new FriendConversation(
      friend,
      this.#store,
      this.#platform,
      this.#avatars.path(toHex(friend.publicKey)),
      this.#recorder,
      () => this.#update({ contacts: this.#contacts() })
    );
    this.#friends.set(conversation.summary.publicKey, conversation);
    return conversation;
  }

  #addGroup(group: Group): GroupConversation {
    const conversation = new GroupConversation(
      group,
      this.#store,
      this.#platform,
      this.#recorder,
      () => this.#update({ groups: this.#groupContacts() })
    );
    this.#groups.set(conversation.summary.chatId, conversation);
    return conversation;
  }

  #addConference(conference: Conference): ConferenceConversation {
    const conversation = new ConferenceConversation(
      conference,
      this.#store,
      this.#platform,
      this.#recorder,
      () => this.#update({ groups: this.#groupContacts() })
    );
    this.#conferences.set(conversation.summary.chatId, conversation);
    return conversation;
  }

  #chatOf(
    key: string
  ): FriendConversation | GroupConversation | ConferenceConversation | undefined {
    return this.#friends.get(key) ?? this.#groups.get(key) ?? this.#conferences.get(key);
  }

  #all(): (FriendConversation | GroupConversation | ConferenceConversation)[] {
    return [...this.#friends.values(), ...this.#groups.values(), ...this.#conferences.values()];
  }

  #contacts(): Contact[] {
    return Array.from(this.#friends.values(), (c) => c.summary).sort(
      (a, b) => compareLast(a, b) || title(a).localeCompare(title(b))
    );
  }

  #groupContacts(): GroupContact[] {
    return [...this.#groups.values(), ...this.#conferences.values()]
      .map((c) => c.summary)
      .sort((a, b) => compareLast(a, b) || a.name.localeCompare(b.name));
  }

  #setRequests(requests: readonly Request[]): void {
    this.#store.saveRequests(requests);
    this.#update({ requests });
  }

  #setInvites(invites: readonly Invite[]): void {
    this.#store.saveInvites(invites);
    this.#update({ invites });
  }

  #invited(invite: Invite): void {
    this.#setInvites([...this.snapshot().invites.filter((i) => i.data !== invite.data), invite]);
  }

  #start(settings: Settings): Tox {
    const profile = this.#store.profile;
    const tox = this.#network.open({
      ...toxOptions(settings),
      experimentalGroupsPersistence: true,
      ...(profile === undefined ? {} : { savedataType: "TOX_SAVE", savedataData: profile }),
    });
    this.#bootstrapper?.[Symbol.dispose]();
    this.#bootstrapper = new Bootstrapper(() => this.#network.bootstrap(tox, settings.nodes));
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
        this.#update({ connection: event.connectionStatus });
        // Save now so the updated DHT nodes are persisted and the next startup will connect faster.
        this.#saveSoon();
        break;
      case "FRIEND_REQUEST": {
        const publicKey = toHex(event.publicKey);
        if (this.#home?.pairs(decode(event.message)) === true) {
          this.#tox.friendAddNorequest(event.publicKey);
          this.#home.named(publicKey, "");
          this.#updateHome();
          this.#save();
          break;
        }
        this.#setRequests([
          ...this.snapshot().requests.filter((r) => r.publicKey !== publicKey),
          { publicKey, message: decode(event.message), time: Date.now() },
        ]);
        break;
      }
      case "FRIEND_CONNECTION_STATUS": {
        const key = toHex(event.friend.publicKey);
        if (this.#home?.isDevice(key) === true) {
          if (event.connectionStatus === "NONE") {
            this.#outboxes.get(key)?.clear();
            this.#blobs.get(key)?.stop();
          }
          this.#home.online(key, event.connectionStatus !== "NONE");
          this.#updateHome();
          break;
        }
        const friend = this.#friend(event.friend);
        friend?.connected(event.connectionStatus);
        if (event.connectionStatus === "NONE") {
          this.#avatars.stop(toHex(event.friend.publicKey));
        } else if (friend !== undefined) {
          this.#avatars.send(this.#selfKey(), event.friend);
        }
        break;
      }
      case "FRIEND_NAME": {
        const key = toHex(event.friend.publicKey);
        if (this.#home?.isDevice(key) === true) {
          this.#home.named(key, decode(event.name));
          this.#updateHome();
        }
        this.#friend(event.friend)?.update({ name: decode(event.name) });
        this.#saveSoon();
        break;
      }
      case "FRIEND_LOSSLESS_PACKET":
        this.#home?.packet(toHex(event.friend.publicKey), event.data);
        break;
      case "FRIEND_STATUS_MESSAGE":
        this.#friend(event.friend)?.update({ statusMessage: decode(event.message) });
        this.#saveSoon();
        break;
      case "FRIEND_STATUS":
        this.#friend(event.friend)?.update({ status: event.status });
        break;
      case "FRIEND_TYPING":
        this.#friend(event.friend)?.update({ typing: event.typing });
        break;
      case "FRIEND_MESSAGE":
        this.#friend(event.friend)?.received(decode(event.message), event.messageType === "ACTION");
        break;
      case "FRIEND_READ_RECEIPT":
        this.#friend(event.friend)?.receipt(event.messageId);
        break;
      case "FILE_RECV":
        if (this.#home?.isDevice(toHex(event.file.friend.publicKey)) === true) {
          if (
            !this.#blobsOf(toHex(event.file.friend.publicKey)).offered(
              event.file,
              event.kind,
              Number(event.fileSize)
            )
          ) {
            event.file.control("CANCEL");
          }
        } else if (event.kind === FileKind.DATA) {
          this.#friend(event.file.friend)?.fileOffered(
            event.file,
            Number(event.fileSize),
            decode(event.filename)
          );
        } else if (event.kind === FileKind.AVATAR) {
          this.#avatars.offered(event.file, Number(event.fileSize));
        } else {
          event.file.control("CANCEL");
        }
        break;
      case "FILE_RECV_CHUNK":
        if (this.#home?.isDevice(toHex(event.file.friend.publicKey)) === true) {
          const blobs = this.#blobsOf(toHex(event.file.friend.publicKey));
          const came = blobs.chunk(event.file, Number(event.position), event.data);
          if (came !== null) {
            this.#home.blobCame(came.blob, came.ok ? blobs.path(came.blob) : null);
          }
        } else if (this.#avatars.owns(event.file)) {
          this.#avatars.chunk(event.file, Number(event.position), event.data);
        } else {
          this.#friend(event.file.friend)?.fileChunk(
            event.file,
            Number(event.position),
            event.data
          );
        }
        break;
      case "FILE_CHUNK_REQUEST":
        if (this.#home?.isDevice(toHex(event.file.friend.publicKey)) === true) {
          this.#blobsOf(toHex(event.file.friend.publicKey)).request(
            event.file,
            Number(event.position),
            event.length
          );
        } else if (this.#avatars.owns(event.file)) {
          this.#avatars.chunkRequest(event.file, Number(event.position), event.length);
        } else {
          this.#friend(event.file.friend)?.fileChunkRequest(
            event.file,
            Number(event.position),
            event.length
          );
        }
        break;
      case "FILE_RECV_CONTROL":
        if (this.#home?.isDevice(toHex(event.file.friend.publicKey)) === true) {
          const blob =
            event.control === "CANCEL"
              ? this.#blobsOf(toHex(event.file.friend.publicKey)).cancelled(event.file)
              : null;
          if (blob !== null) {
            this.#home.blobCame(blob, null);
          }
        } else if (this.#avatars.owns(event.file)) {
          if (event.control === "CANCEL") {
            this.#avatars.stop(toHex(event.file.friend.publicKey), event.file);
          }
        } else {
          this.#friend(event.file.friend)?.fileControl(event.file, event.control);
        }
        break;
      case "GROUP_INVITE":
        this.#invited({
          kind: "group",
          friend: toHex(event.friend.publicKey),
          groupName: decode(event.groupName),
          data: toHex(event.inviteData),
          time: Date.now(),
        });
        break;
      case "GROUP_SELF_JOIN":
        this.#group(event.group)?.joined();
        this.#saveSoon();
        break;
      case "GROUP_PEER_JOIN": {
        const group = this.#group(event.group);
        group?.peerJoined(event.peer);
        // Toxcore does not persist ignored peers across sessions, so we have to re-apply it here.
        const key = toHex(event.peer.publicKey);
        if (group !== undefined && this.#store.ignored(group.summary.chatId).includes(key)) {
          event.peer.setIgnore(true);
          group.peerChanged(event.peer.number, { ignored: true });
        }
        break;
      }
      case "GROUP_PEER_NAME":
        this.#group(event.group)?.peerChanged(event.peer.number, { name: decode(event.name) });
        break;
      case "GROUP_PEER_STATUS":
        this.#group(event.group)?.peerChanged(event.peer.number, { status: event.status });
        break;
      case "GROUP_PEER_EXIT":
        this.#group(event.group)?.peerLeft(event.peer.number);
        break;
      case "GROUP_TOPIC":
        this.#group(event.group)?.update({ topic: decode(event.topic) });
        this.#saveSoon();
        break;
      case "GROUP_PRIVACY_STATE":
      case "GROUP_TOPIC_LOCK":
      case "GROUP_PEER_LIMIT":
      case "GROUP_PASSWORD":
        this.#group(event.group)?.settingsChanged();
        this.#saveSoon();
        break;
      case "GROUP_MODERATION":
        this.#group(event.group)?.rolesChanged();
        this.#saveSoon();
        break;
      case "GROUP_MESSAGE":
      case "GROUP_PRIVATE_MESSAGE":
        this.#group(event.group)?.received(
          event.peer,
          decode(event.message),
          event.messageType === "ACTION",
          event.type === "GROUP_PRIVATE_MESSAGE"
        );
        break;
      case "CONFERENCE_INVITE":
        this.#invited({
          kind: "conference",
          friend: toHex(event.friend.publicKey),
          groupName: "",
          data: toHex(event.cookie),
          time: Date.now(),
        });
        break;
      case "CONFERENCE_CONNECTED":
        this.#conference(event.conference)?.connected();
        this.#saveSoon();
        break;
      case "CONFERENCE_PEER_LIST_CHANGED":
        this.#conference(event.conference)?.peersChanged();
        break;
      case "CONFERENCE_PEER_NAME":
        this.#conference(event.conference)?.peersChanged();
        break;
      case "CONFERENCE_TITLE":
        this.#conference(event.conference)?.titleChanged();
        this.#saveSoon();
        break;
      case "CONFERENCE_MESSAGE":
        if (!event.peer.isOurs) {
          this.#conference(event.conference)?.received(
            decode(event.peer.name),
            toHex(event.peer.publicKey),
            decode(event.message),
            event.messageType === "ACTION"
          );
        }
        break;
    }
  }

  #friend(friend: Friend): FriendConversation | undefined {
    return this.#friends.get(toHex(friend.publicKey));
  }

  #group(group: Group): GroupConversation | undefined {
    return this.#groups.get(toHex(group.chatId));
  }

  #conference(conference: Conference): ConferenceConversation | undefined {
    return this.#conferences.get(toHex(conference.id));
  }

  #update(change: Partial<SessionState>): void {
    this.#state.set({ ...this.snapshot(), ...change });
    this.#hold();
    this.#home?.reconcileSoon();
  }

  /** Register this profile's account in `Holdings` with this device marked as home. */
  #hold(): void {
    this.#platform.holdings.hold({
      account: publicKey(this.#tox.publicKey),
      name: this.snapshot().name,
      home: true,
    });
  }

  #updateHome(): void {
    this.#update({ home: this.#home?.state ?? null });
  }

  /** Initialise the `HomeSide` coordinator from stored sync events. */
  #homeSide(): HomeSide {
    return new HomeSide(
      this.#tox.publicKey,
      this.#store,
      this.#host,
      this.#platform.files,
      `${this.#platform.deviceName} (${APP})`,
      () => deviceInfo(this.#platform)
    );
  }

  get #blobDir(): string {
    return `${this.#platform.dir}/blobs`;
  }

  /**
   * Get the `Blobs` transfer manager for a linked device (creating it on
   * demand). All devices share the same blob cache directory.
   */
  #blobsOf(device: string): Blobs {
    let blobs = this.#blobs.get(device);
    if (blobs === undefined) {
      blobs = new Blobs(this.#platform.files, this.#blobDir);
      this.#blobs.set(device, blobs);
    }
    return blobs;
  }

  #forgetDevice(key: string): void {
    this.#outboxes.get(key)?.clear();
    this.#outboxes.delete(key);
    this.#blobs.get(key)?.stop();
    this.#blobs.delete(key);
    try {
      this.#tox.friendByPublicKey(fromHex(key)).delete();
    } catch (e) {
      // The device was probably already removed from the friend list, so just ignore this error.
      if (!(e instanceof FriendByPublicKeyError)) {
        throw e;
      }
    }
    this.#updateHome();
    this.#save();
  }

  /** Callbacks allowing `HomeSide` to drive local profile actions. */
  readonly #host: HomeHost = {
    snapshot: () => this.snapshot(),
    log: (message) => this.#platform.log(message),
    lastOnline: (key) => {
      const time = tried(() => this.#tox.friendByPublicKey(fromHex(key)).lastOnline.getTime());
      // Toxcore returns 0 if the friend has never been seen online.
      return time === null || time === 0 ? null : time;
    },
    sendFor: (chat, text, action, intent, to) =>
      this.#chatOf(chat.key)?.sendFor(text, action, intent, to),
    markRead: (key) => this.#chatOf(key)?.read(),
    setName: (name) => this.setName(name),
    setStatusMessage: (message) => this.setStatusMessage(message),
    setStatus: (status) => this.setStatus(status),
    accept: (key) => this.accept(key),
    decline: (key) => this.decline(key),
    remove: (key) => this.remove(key),
    setMute: (key, mute) => this.setMute(key, mute),
    befriend: (pk, nospam, message) =>
      this.#befriend(
        nospam === null
          ? this.#tox.friendAddNorequest(pk)
          : this.#tox.friendAdd(toxAddress(pk, nospam), message ?? "")
      ),
    createChat: (kind, name, privacy) => tried(() => this.#create(kind, name, privacy)),
    joinChat: (chatId, password) => tried(() => this.#joinGroup(chatId, password)),
    joinInvite: (invite, password) => tried(() => this.#join(invite, password)),
    // Just drop the local invite here, because the linked device already
    // recorded the decline in the account.
    declineInvite: (invite) => this.#dropInvite(invite),
    invite: (chatId, friend) => tried(() => this.invite(chatId, friend)),
    setTopic: (chatId, topic) => tried(() => this.setTopic(chatId, topic)),
    setTopicLock: (chatId, locked) => tried(() => this.setTopicLock(chatId, locked)),
    setPrivacy: (chatId, privacy) => tried(() => this.setPrivacy(chatId, privacy)),
    setPassword: (chatId, password) => tried(() => this.setPassword(chatId, password)),
    setPeerLimit: (chatId, limit) => tried(() => this.setPeerLimit(chatId, limit)),
    setGroupName: (chatId, name) => tried(() => this.setGroupName(chatId, name)),
    setRole: (chatId, peer, role) => tried(() => this.setRole(chatId, peer, role)),
    kick: (chatId, peer) => tried(() => this.kick(chatId, peer)),
    leave: (chatId) => this.leave(chatId),
    selfKey: (chatId) => {
      const group = this.#groups.get(chatId)?.group;
      return group === undefined
        ? undefined
        : (tried(() => toHex(group.selfPublicKey)) ?? undefined);
    },
    forgetDevice: (key) => this.#forgetDevice(key),
    changed: () => this.#updateHome(),
    fetched: (blob) => {
      const path = blobPath(this.#blobDir, blob);
      return this.#platform.files.sizeOf(path) >= 0 ? path : undefined;
    },
    fetch: (device, blob) => this.#blobsOf(device).want(blob),
    serve: (device, blob, path) =>
      this.#blobsOf(device).serve(this.#tox.friendByPublicKey(fromHex(device)), blob, path),
    avatarPath: (blob) => {
      const keys = [this.#selfKey(), ...this.#friends.keys()];
      const key = keys.find((k) => this.#store.avatar(k)?.toLowerCase() === blob);
      return key === undefined ? undefined : this.#avatars.path(key);
    },
    sendFileFor: (key, source, intent) => this.#friends.get(key)?.sendFileFor(source, intent),
    answerFile: (key, index, accept) => this.#friends.get(key)?.answer(String(index), accept),
    setAvatar: (png) => this.setAvatar(png),
    callFor: (device, friend, action) => {
      const conversation = this.#friends.get(friend);
      if (action.type === "hangUp") {
        this.#calls.relayHangUp(friend);
      } else if (conversation !== undefined) {
        this.#platform.cancel(CALL_TAG);
        this.#calls.relay(
          conversation.friend,
          this.#tox.friendByPublicKey(fromHex(device)),
          action.video
        );
      }
    },
    sendTo: (key, packets) => {
      let outbox = this.#outboxes.get(key);
      if (outbox === undefined) {
        outbox = new Outbox();
        this.#outboxes.set(key, outbox);
      }
      outbox.send(this.#tox.friendByPublicKey(fromHex(key)), packets);
    },
  };

  /** Hooks forwarding local chat activity to `HomeSide` for account sync. */
  readonly #recorder: Recorder = {
    received: (key, message) => this.#home?.received(key, message),
    wrote: (key, parts) => this.#home?.wrote(key, parts),
    accepted: (key, message) => this.#home?.accepted(key, message),
    delivered: (key, message) => this.#home?.delivered(key, message),
    called: (key, message) => this.#home?.called(key, message),
    file: (key, message) => this.#home?.file(key, message),
  };

  #save(): void {
    this.#store.saveProfile(this.#tox.savedata);
  }

  /**
   * Schedule a profile save on the next tick so bursts of incoming events only
   * do one write. If we dispose the session before it runs, it will be skipped.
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

  [Symbol.dispose](): void {
    this.#save();
    this.#disposed = true;
    this.#unheld();
    this.#home?.stop();
    for (const outbox of this.#outboxes.values()) {
      outbox.clear();
    }
    this.#bootstrapper?.[Symbol.dispose]();
    this.#calls[Symbol.dispose]();
    for (const friend of this.#friends.values()) {
      friend.stop();
    }
    this.#tox[Symbol.dispose]();
  }
}
