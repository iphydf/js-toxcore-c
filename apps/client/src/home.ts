import {
  accountGraph,
  AccountState,
  chatGraph,
  DecodeError,
  tryDecodeEvent,
  decodeMessage,
  encodeMessage,
  Facts,
  Frame,
  friendGraph,
  HELLO,
  idOf,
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
  type ReadMark,
  type SessionMessage,
} from "js-toxcore-c/sync";

/** How long a pairing code remains valid (in milliseconds). */
export const PAIRING_MS = 10 * 60 * 1000;

/**
 * Result of handling an incoming device message. The caller must execute any
 * actions present here.
 */
export interface Taken {
  /** Accepted device events in rank order. */
  readonly events: readonly (readonly [EventId, Event])[];
  /** Blob ID requested by the device. This is null if no blob was requested. */
  readonly wantBlob: BlobId | null;
  /** Blob ID that the device does not have. This is null if not applicable. */
  readonly noBlob: BlobId | null;
  /** Call action for a friend. This is null if the message was not a call action. */
  readonly call: { readonly friend: PublicKey; readonly action: CallAction } | null;
  /** Monotonic read marks received from the device that advanced home state. */
  readonly read: readonly ReadMark[];
}

const NOTHING: Taken = { events: [], wantBlob: null, noBlob: null, call: null, read: [] };

/**
 * Active sync session state for an online linked device. This is created when
 * the device connects and deleted on disconnect.
 */
interface DeviceSession {
  readonly incoming: Frame.Reassembler;
  /** True once the device has sent a hello advertising account sync support. */
  on: boolean;
  /**
   * Buffered raw device events waiting for missing parent events. We keep them
   * here until all parents exist locally.
   */
  waiting: Uint8Array[];
  /**
   * Parent event IDs requested in this session. If an event cannot be accepted,
   * we will not request it a second time.
   */
  readonly asked: Set<EventId>;
}

/**
 * Account event log and sync session manager for the home device. This class
 * does not use Tox directly; the caller passes incoming device packets in and
 * executes the returned actions.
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
  readonly #readMarks = new Map<GraphId, readonly [number, EventId]>();

  /** `keep` persists newly added events; `send` must deliver packets to the device in order. */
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
    for (const [g, v] of this.#state.read) {
      this.#readMarks.set(g, v);
    }
  }

  /** Highest known read mark for `graph` (from both legacy `readUpTo` and live `read`). */
  readMark(graph: GraphId): readonly [number, EventId] | undefined {
    const legacy = this.#state.read.get(graph);
    const live = this.#readMarks.get(graph);
    if (legacy === undefined) return live;
    if (live === undefined) return legacy;
    return live[0] > legacy[0] || (live[0] === legacy[0] && live[1] > legacy[1]) ? live : legacy;
  }

  /** Advance local read marks on the home and broadcast to active device sessions. */
  markRead(marks: readonly ReadMark[]): void {
    const advanced = Session.mergeRead(marks, this.#readMarks);
    if (advanced.length === 0) return;
    const batches = Session.readBatches(advanced);
    for (const [pk, s] of this.#sessions) {
      if (s.on) this.#message(pk, batches);
    }
  }

  /**
   * Current account state folded from the account graph. This is updated
   * incrementally when possible.
   */
  get state(): AccountState {
    return this.#state;
  }

  /** Known device names indexed by public key (including the home device). */
  get devices(): ReadonlyMap<PublicKey, string> {
    return this.#state.devices;
  }

  isDevice(pk: PublicKey): boolean {
    return pk !== this.account && this.#state.devices.has(pk);
  }

  /**
   * Create and append a new home-authored event on top of the current graph
   * heads. This returns the new event ID.
   */
  write(graph: GraphId, content: Content, time = Date.now()): EventId {
    const [id, bytes] = this.store.create(graph, this.account, time, content);
    this.#added([[id, bytes]]);
    return id;
  }

  /** Start a new sync session when a linked device connects. This is a no-op for non-devices. */
  online(device: PublicKey): void {
    // Tox also reports online when a device switches between TCP and UDP.
    if (!this.isDevice(device) || this.#sessions.has(device)) {
      return;
    }
    this.#sessions.set(device, {
      incoming: new Frame.Reassembler(),
      on: false,
      waiting: [],
      asked: new Set(),
    });
    this.#message(device, [HELLO]);
  }

  offline(device: PublicKey): void {
    this.#sessions.delete(device);
  }

  /**
   * Handle an incoming lossless packet. Packets sent by non-devices or without
   * an active session are just ignored.
   */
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

  /**
   * Broadcast updated live facts to all active device sessions. This does
   * nothing if the facts have not changed.
   */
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
        this.#message(device, Session.factBatches(live.all(), true));
      }
    }
  }

  /**
   * Start pairing with `code`. The code can be used once and will expire
   * `PAIRING_MS` after `now`.
   */
  pairWith(code: string, now: number): void {
    this.#pairing = { code, until: now + PAIRING_MS };
  }

  /**
   * Check whether a friend request message matches the active pairing code. If
   * it matches, the code is consumed so it cannot be reused.
   */
  pairs(message: string, now: number): boolean {
    const pairing = this.#pairing;
    if (pairing === null || now > pairing.until || message !== `pair:${pairing.code}`) {
      return false;
    }
    this.#pairing = null;
    return true;
  }

  /** Request a blob over the device sync session. This does nothing if the device is offline. */
  wantBlob(device: PublicKey, blob: BlobId): void {
    this.#message(device, [{ type: "wantBlob", blob }]);
  }

  /** Notify a device that we do not have the requested blob. */
  noBlob(device: PublicKey, blob: BlobId): void {
    this.#message(device, [{ type: "noBlob", blob }]);
  }

  #received(device: PublicKey, session: DeviceSession, message: SessionMessage): Taken {
    if (message.type === "hello") {
      const on = syncsAccounts(message.features);
      // If the session is already active, the device probably restarted before
      // Tox noticed, so we must send HELLO back.
      const again = session.on;
      session.on = on;
      if (on) {
        const readMsgs = Session.readBatches(
          [...this.#readMarks.entries()]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([graph, [rank, event]]) => ({ graph, rank, event }))
        );
        this.#message(device, [
          ...(again ? [HELLO] : []),
          Session.summary(this.store),
          ...Session.factBatches(this.#live.all(), true),
          ...readMsgs,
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
      case "read": {
        const advanced = Session.mergeRead(message.marks, this.#readMarks);
        if (advanced.length > 0) {
          const batches = Session.readBatches(advanced);
          for (const [other, s] of this.#sessions) {
            if (s.on && other !== device) this.#message(other, batches);
          }
        }
        return { ...NOTHING, read: advanced };
      }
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
   * Accept permitted device events once all parent events exist locally. We
   * also request any missing parents over the session.
   */
  #take(
    device: PublicKey,
    session: DeviceSession,
    incoming: readonly Uint8Array[]
  ): [EventId, Event][] {
    // Deduplicate events, because previously buffered events can be re-sent.
    const decoded = new Map<EventId, [Event, Uint8Array]>();
    for (const bytes of [...session.waiting, ...incoming]) {
      const id = idOf(bytes);
      if (decoded.has(id) || this.store.member(id)) {
        continue;
      }
      const event = tryDecodeEvent(bytes);
      if (!(event instanceof DecodeError) && event.author === device) {
        decoded.set(id, [event, bytes]);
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
          // Events with an invalid rank are rejected by restore() and just dropped.
          if (this.store.restore(id, bytes) === undefined) {
            taken.push([id, event]);
            added.push([id, bytes]);
            // Adding this event may unblock other buffered events that depend on it.
            progress = true;
          }
        } else {
          held.push(entry);
        }
      }
      pending = held;
    }
    this.#added(added, device);
    session.waiting = pending.map(([, [, bytes]]) => bytes);
    const missing = new Set(
      pending.flatMap(([, [event]]) =>
        event.parents.filter((p) => !this.store.member(p) && !session.asked.has(p))
      )
    );
    missing.forEach((p) => session.asked.add(p));
    this.#message(device, Session.want([...missing]));
    return taken;
  }

  /**
   * Persist new events, fold any account-graph updates into the state, and
   * forward them to all online devices (except `author`).
   */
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
      // A device event was inserted below the current heads, so we must refold
      // the entire account state.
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

  /**
   * Check whether no other head in the graph orders after this event (by rank,
   * then ID). This is used to decide if we can apply the event incrementally.
   */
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

  /**
   * Check whether a device is permitted to author this event. Account events
   * for previously left chats are still allowed, because later events may build
   * on them.
   */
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
        case "setting":
        case "clearSetting":
        case "answerInvite":
        case "inviteToChat":
          return true;
        case "wantFriend":
        case "unwantFriend":
          return c.pk !== this.account && !this.isDevice(c.pk) && c.pk !== device;
        case "wish":
          return isWishable(c.subject, c.value);
        case "deviceGone":
          return c.pk !== this.account;
        case "deviceInfo":
        case "pushEndpoint":
          return c.device === device;
        default:
          return false;
      }
    }
    if (this.#friendChats().has(event.graph)) {
      return c.type === "send" || c.type === "fileAnswered" || (c.type === "file" && sendsBlob(c));
    }
    // Messages for chats we are temporarily out of are still allowed (they will
    // wait until we rejoin).
    const chats = [...state.joinedChats, ...this.#wereIn()].map(chatGraph);
    if (chats.includes(event.graph)) {
      return c.type === "send" || c.type === "sendPrivately" || (c.type === "file" && sendsBlob(c));
    }
    return false;
  }

  /** Graph IDs for all currently wanted friends of the account. */
  #friendChats(): Set<GraphId> {
    return new Set(
      [...this.#state.friends]
        .filter(([, f]) => f.wanted)
        .map(([pk]) => friendGraph(this.account, pk))
    );
  }

  /** All chats that have ever had a `joined` fact in the account state (even if currently left). */
  #wereIn(): ChatId[] {
    return this.#state.facts
      .all()
      .flatMap(([s, v]) => (s.type === "chat" && v.type === "joined" ? [s.chat] : []));
  }
}

/** Return true if a device file event is an outgoing transfer with a blob ID. */
function sendsBlob(c: Extract<Content, { type: "file" }>): boolean {
  return !c.incoming && c.blob !== null;
}

/** JSON replacer used with `JSON.stringify` to encode `Uint8Array` values as hex strings. */
function hexBytes(_key: string, value: unknown): unknown {
  return value instanceof Uint8Array
    ? Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("")
    : value;
}
