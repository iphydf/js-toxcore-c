import {
  accountGraph,
  AccountState,
  chatGraph,
  DecodeError,
  decodeEvent,
  decodeMessage,
  encodeMessage,
  Facts,
  Frame,
  friendGraph,
  HOME_HELLO,
  idOf,
  isOpen,
  isWishable,
  Session,
  subjectKey,
  syncsAccounts,
  type BlobId,
  type CallAction,
  type ChatId,
  type Content,
  type Event,
  type EventId,
  type EventStore,
  type GraphId,
  type PublicKey,
  type Scope,
  type SessionMessage,
} from "js-toxcore-c/sync";

/** The time a pairing code works for. */
export const PAIRING_MS = 10 * 60 * 1000;

/** Requests from a device message. */
export interface Taken {
  /** Device events in rank order. */
  readonly events: readonly (readonly [EventId, Event])[];
  /** Requested blob ID. */
  readonly wantBlob: BlobId | null;
  /** Blob ID that the device lacks. */
  readonly noBlob: BlobId | null;
  /** Call action for a friend. */
  readonly call: { readonly friend: PublicKey; readonly action: CallAction } | null;
}

const NOTHING: Taken = { events: [], wantBlob: null, noBlob: null, call: null };

/** A sync session with a device that is online. */
interface DeviceSession {
  readonly incoming: Frame.Reassembler;
  /** Whether the device said hello and syncs the account. */
  on: boolean;
  /** Device events that wait for their parents. */
  waiting: Uint8Array[];
}

/**
 * Account events on the home and sync sessions with devices. It doesn't use
 * Tox: the caller passes device packets in and carries out taken events.
 */
export class Home {
  readonly account: PublicKey;
  readonly store: EventStore;
  readonly #graph: GraphId;
  readonly #keep: (id: EventId, bytes: Uint8Array) => void;
  readonly #send: (device: PublicKey, packets: readonly Uint8Array[]) => void;
  readonly #sessions = new Map<PublicKey, DeviceSession>();
  #state: AccountState;
  #pairing: { readonly code: string; readonly until: number } | null = null;
  #live = new Facts();
  #liveKey = "";

  /** `keep` stores new events. `send` sends packets to a device in order. */
  constructor(
    account: PublicKey,
    store: EventStore,
    keep: (id: EventId, bytes: Uint8Array) => void,
    send: (device: PublicKey, packets: readonly Uint8Array[]) => void
  ) {
    this.account = account;
    this.store = store;
    this.#graph = accountGraph(account);
    this.#keep = keep;
    this.#send = send;
    this.#state = AccountState.of(this.#graph, store);
  }

  /** The account state folded from the account graph. */
  get state(): AccountState {
    return this.#state;
  }

  /** Device names by key, including the home. */
  get devices(): ReadonlyMap<PublicKey, string> {
    return this.#state.devices;
  }

  isDevice(pk: PublicKey): boolean {
    return pk !== this.account && this.#state.devices.has(pk);
  }

  /** Write an event of the home after all events of its graph. */
  write(graph: GraphId, content: Content, time = Date.now()): EventId {
    const [id, bytes] = this.store.create(graph, this.account, time, content);
    this.#added([[id, bytes]]);
    return id;
  }

  /** Start a session when a device comes online. */
  online(device: PublicKey): void {
    if (!this.isDevice(device)) {
      return;
    }
    this.#sessions.set(device, { incoming: new Frame.Reassembler(), on: false, waiting: [] });
    this.#message(device, [HOME_HELLO]);
  }

  offline(device: PublicKey): void {
    this.#sessions.delete(device);
  }

  /** Take a packet from a friend. Only devices with a session get anything. */
  received(device: PublicKey, packet: Uint8Array): Taken {
    const session = this.#sessions.get(device);
    if (session === undefined || !this.isDevice(device)) {
      return NOTHING;
    }
    let message: SessionMessage | null;
    try {
      const bytes = session.incoming.push(packet);
      message = bytes === null ? null : decodeMessage(bytes);
    } catch (e) {
      if (e instanceof DecodeError) {
        return NOTHING;
      }
      throw e;
    }
    return message === null ? NOTHING : this.#received(device, session, message);
  }

  /** Give the devices in session the live facts, if they changed. */
  setLive(live: Facts): void {
    const key = JSON.stringify(
      live.all().map(([s, v]) => [subjectKey(s), v]),
      hexBytes
    );
    if (key === this.#liveKey) {
      return;
    }
    this.#live = live;
    this.#liveKey = key;
    for (const [device, session] of this.#sessions) {
      if (session.on) {
        this.#message(device, [{ type: "facts", facts: live.all(), all: true }]);
      }
    }
  }

  /** Start pairing with `code`, which works once until `PAIRING_MS` after `now`. */
  pairWith(code: string, now: number): void {
    this.#pairing = { code, until: now + PAIRING_MS };
  }

  /** Check a friend request message for the pairing code, which it then uses up. */
  pairs(message: string, now: number): boolean {
    const pairing = this.#pairing;
    if (pairing === null || now > pairing.until || message !== `pair:${pairing.code}`) {
      return false;
    }
    this.#pairing = null;
    return true;
  }

  /** Ask a device in session for a blob. */
  wantBlob(device: PublicKey, blob: BlobId): void {
    this.#message(device, [{ type: "wantBlob", blob }]);
  }

  /** Tell a device that we lack a blob. */
  noBlob(device: PublicKey, blob: BlobId): void {
    this.#message(device, [{ type: "noBlob", blob }]);
  }

  #received(device: PublicKey, session: DeviceSession, message: SessionMessage): Taken {
    if (message.type === "hello") {
      const on = syncsAccounts(message.features);
      // A repeated hello means the device restarted before Tox noticed.
      const again = session.on;
      session.on = on;
      if (on) {
        this.#message(device, [
          ...(again ? [HOME_HELLO] : []),
          Session.summary(this.store),
          { type: "facts", facts: this.#live.all(), all: true },
        ]);
      }
      return NOTHING;
    }
    if (!session.on) {
      return NOTHING;
    }
    switch (message.type) {
      case "events":
        return { ...NOTHING, events: this.#take(device, session, message.events) };
      case "wantBlob":
        return { ...NOTHING, wantBlob: message.blob };
      case "noBlob":
        return { ...NOTHING, noBlob: message.blob };
      case "call":
        return { ...NOTHING, call: { friend: message.friend, action: message.action } };
      case "facts":
        return NOTHING;
      default: {
        const read = Session.reading(message);
        this.#message(
          device,
          read === null ? Session.answer(this.store, message) : Session.answerRead(this.store, read)
        );
        return NOTHING;
      }
    }
  }

  /**
   * Take permitted device events once all parents exist locally. Ask for
   * missing parents.
   */
  #take(
    device: PublicKey,
    session: DeviceSession,
    incoming: readonly Uint8Array[]
  ): [EventId, Event][] {
    // Each event once. An event that waited may come again.
    const decoded = new Map<EventId, [Event, Uint8Array]>();
    for (const bytes of [...session.waiting, ...incoming]) {
      const id = idOf(bytes);
      if (decoded.has(id) || this.store.member(id)) {
        continue;
      }
      try {
        const event = decodeEvent(bytes);
        if (event.author === device) {
          decoded.set(id, [event, bytes]);
        }
      } catch (e) {
        if (!(e instanceof DecodeError)) {
          throw e;
        }
      }
    }
    let pending = [...decoded].sort(([, [a]], [, [b]]) => a.rank - b.rank);
    const taken: [EventId, Event][] = [];
    const added: [EventId, Uint8Array][] = [];
    for (let progress = true; progress;) {
      progress = false;
      const held: typeof pending = [];
      for (const entry of pending) {
        const [id, [event, bytes]] = entry;
        if (!this.#allowed(device, event)) {
          continue;
        }
        const rooted = event.parents.length > 0 || event.rank === 0;
        if (rooted && event.parents.every((p) => this.store.member(p))) {
          this.store.restore(id, bytes);
          taken.push([id, event]);
          added.push([id, bytes]);
          // It may let events that wait in.
          progress = true;
        } else {
          held.push(entry);
        }
      }
      pending = held;
    }
    this.#added(added, device);
    session.waiting = pending.map(([, [, bytes]]) => bytes);
    const missing = new Set(
      pending.flatMap(([, [event]]) => event.parents.filter((p) => !this.store.member(p)))
    );
    this.#message(device, Session.want([...missing]));
    return taken;
  }

  /** Keep new events, fold the account ones, and send them to the devices but `author`. */
  #added(added: readonly (readonly [EventId, Uint8Array])[], author?: PublicKey): void {
    if (added.length === 0) {
      return;
    }
    const mine = added.flatMap(([id]) => {
      const event = this.store.lookup(id);
      return event?.graph === this.#graph ? [[id, event] as const] : [];
    });
    if (mine.every(([id, event]) => this.#onTop(id, event))) {
      for (const [id, event] of mine) {
        this.#state.apply(id, event.content);
      }
    } else {
      // A device event landed below the top. Fold the account again.
      this.#state = AccountState.of(this.#graph, this.store);
    }
    for (const device of this.#sessions.keys()) {
      if (!this.isDevice(device)) {
        this.#sessions.delete(device);
      }
    }
    for (const [id, bytes] of added) {
      this.#keep(id, bytes);
    }
    for (const [device, session] of this.#sessions) {
      if (session.on && device !== author) {
        this.#message(device, Session.batches(added.map(([, bytes]) => bytes)));
      }
    }
  }

  /** Check that no other event of the graph comes after this one in rank order. */
  #onTop(id: EventId, event: Event): boolean {
    return this.store
      .headsOf(event.graph)
      .every(
        (h) =>
          h === id ||
          (this.store.lookup(h)?.rank ?? 0) < event.rank ||
          ((this.store.lookup(h)?.rank ?? 0) === event.rank && h < id)
      );
  }

  #message(device: PublicKey, messages: readonly SessionMessage[]): void {
    if (messages.length > 0 && this.#sessions.has(device) && this.isDevice(device)) {
      this.#send(
        device,
        messages.flatMap((m) => Frame.frames(encodeMessage(m)))
      );
    }
  }

  /** Check that a device may write the event. */
  #allowed(device: PublicKey, event: Event): boolean {
    const c = event.content;
    const state = this.#state;
    if (event.graph === this.#graph) {
      switch (c.type) {
        case "readUpTo":
        case "mergeChat":
        case "relayBot":
        case "device":
        case "newChat":
        case "joinChat":
          return true;
        case "setting":
        case "clearSetting":
          return this.#ours(c.scope);
        case "wantFriend":
        case "unwantFriend":
          return c.pk !== this.account && !this.isDevice(c.pk) && c.pk !== device;
        case "answerInvite": {
          const invite = state.invites.get(c.invite);
          return invite !== undefined && isOpen(invite);
        }
        case "wish":
          return isWishable(c.subject, c.value);
        case "deviceGone":
          return c.pk !== this.account;
        case "deviceInfo":
        case "pushEndpoint":
          return c.device === device;
        case "inviteToChat":
          return state.joinedChats.some((chat) => chatGraph(chat) === chatGraph(c.chat));
        default:
          return false;
      }
    }
    if (this.#friendChats().has(event.graph)) {
      return c.type === "send" || c.type === "fileAnswered" || (c.type === "file" && sendsBlob(c));
    }
    // Messages to a chat we're out of for now wait until we're back.
    const chats = [...state.joinedChats, ...this.#wereIn()].map(chatGraph);
    if (chats.includes(event.graph)) {
      return c.type === "send" || c.type === "sendPrivately" || (c.type === "file" && sendsBlob(c));
    }
    return false;
  }

  /** The graphs of the friends of the account. */
  #friendChats(): Set<GraphId> {
    return new Set(
      [...this.#state.friends]
        .filter(([, f]) => f.wanted)
        .map(([pk]) => friendGraph(this.account, pk))
    );
  }

  /** Get chats with any joined fact. */
  #wereIn(): ChatId[] {
    return this.#state.facts
      .all()
      .flatMap(([s, v]) => (s.type === "chat" && v.type === "joined" ? [s.chat] : []));
  }

  #ours(scope: Scope): boolean {
    switch (scope.type) {
      case "account":
        return true;
      case "conversation":
        return (
          this.#friendChats().has(scope.graph) ||
          this.#state.joinedChats.some((chat) => chatGraph(chat) === scope.graph)
        );
      case "unknown":
        return false;
    }
  }
}

/** Check that a device file event sends a blob. */
function sendsBlob(c: Extract<Content, { type: "file" }>): boolean {
  return !c.incoming && c.blob !== null;
}

/** Write bytes as hex in `JSON.stringify`. */
function hexBytes(_key: string, value: unknown): unknown {
  return value instanceof Uint8Array
    ? Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("")
    : value;
}
