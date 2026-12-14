import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  accountGraph,
  decodeMessage,
  encodeMessage,
  Frame,
  friendGraph,
  fromHex,
  HELLO,
  idOf,
  publicKey,
  type EventId,
  type ReadMark,
  type SessionMessage,
} from "js-toxcore-c/sync";

import type { ChatRef } from "../src/conversations.ts";
import { HomeSide, type HomeHost } from "../src/homeside.ts";
import type { Contact, GroupContact, SessionState } from "../src/model.ts";
import { defaultSettings, Store, type Recipient } from "../src/store.ts";
import { MemoryStorage, nodeFiles } from "./util.ts";

/** Shared home conformance cases. These are documented in conformance/README.md. */
interface Case {
  readonly name: string;
  readonly events: readonly { readonly bytes: string }[];
  readonly outcome: Outcome;
  readonly away?: Outcome;
}

type Outcome = string | { readonly with_group_files: string; readonly without: string };

const cases = JSON.parse(
  readFileSync(`${import.meta.dirname}/../../../test/sync/conformance/home.json`, "utf8")
) as {
  readonly keys: Record<string, string>;
  readonly home: Record<"friends" | "groups" | "conferences" | "away" | "gone", string[]>;
  readonly homes: readonly Case[];
};

/** Extract the expected outcome. JS Tox does not support group file transfers. */
function expected(outcome: Outcome): string {
  return typeof outcome === "string" ? outcome : outcome.without;
}

const KEYS = Object.fromEntries(
  Object.entries(cases.keys).map(([name, key]) => [name, key.toUpperCase()])
);

const draft = { text: "" };

function contact(key: string): Contact {
  return {
    publicKey: key,
    name: "",
    nickname: "",
    statusMessage: "",
    status: "NONE",
    connection: "UDP",
    typing: false,
    avatar: undefined,
    hideAfterZero: false,
    unread: 0,
    last: undefined,
    draft,
    mute: null,
  };
}

function group(id: string, kind: "group" | "conference", joined: boolean): GroupContact {
  return {
    chatId: id.toUpperCase(),
    kind,
    name: "",
    topic: "",
    joined,
    peers: [],
    selfName: "",
    selfRole: "user",
    privacy: "private",
    topicLock: false,
    password: "",
    peerLimit: 0,
    unread: 0,
    last: undefined,
    draft,
    mute: null,
  };
}

/**
 * Stub home host for conformance cases. Messages to unjoined ("away") chats
 * remain queued until reconnect, just like in the real app.
 */
const INFO = { app: "home", host: "", os: "", accounts: [] };

class Profile implements HomeHost {
  readonly store: Store;
  readonly #away: Set<string>;
  readonly #groups: GroupContact[];
  /** Device message outcomes: "sends" or "waits". */
  readonly done = new Map<EventId, string>();
  /** Whether the home asked the device for a blob. */
  askedForBlob = false;
  /** Read marks sent to the device. */
  readonly marks: ReadMark[] = [];
  /** Number of chats marked read because the device read them. */
  reads = 0;
  /** Unread messages from each friend. */
  unread = 0;
  /** Logged messages. */
  readonly logged: string[] = [];

  lastOnline(): number | null {
    return null;
  }

  log(message: string): void {
    this.logged.push(message);
  }

  constructor(store: Store, back: boolean) {
    this.store = store;
    const home = cases.home;
    this.#away = new Set(back ? [] : home.away.map((id) => id.toUpperCase()));
    this.#groups = [
      ...home.groups.map((id) => group(id, "group", true)),
      ...home.conferences.map((id) => group(id, "conference", true)),
      ...home.away.map((id) => group(id, "group", back)),
      ...(back ? home.gone.map((id) => group(id, "group", true)) : []),
    ];
  }

  snapshot(): SessionState {
    return {
      address: KEYS["me"]! + "00000000" + "0000",
      name: "Me",
      statusMessage: "",
      status: "NONE",
      connection: "UDP",
      avatar: undefined,
      settings: defaultSettings,
      contacts: cases.home.friends.map((key) => ({
        ...contact(key.toUpperCase()),
        unread: this.unread,
      })),
      groups: this.#groups,
      requests: [],
      invites: [],
      linked: null,
      home: null,
      call: null,
    };
  }

  sendFor(chat: ChatRef, text: string, action: boolean, intent: EventId, to?: Recipient): void {
    this.store.add(chat.key, {
      time: 0,
      outgoing: true,
      action,
      text,
      delivered: false,
      event: intent,
      ...(to === undefined ? {} : { private: true, to }),
    });
    this.done.set(intent, this.#away.has(chat.key) ? "waits" : "sends");
  }

  /** Flush queued device messages once the home rejoins all chats. */
  reconnected(): void {
    for (const g of this.#groups) {
      for (const index of this.store.pending(g.chatId)) {
        const event = this.store.message(g.chatId, index)?.event as EventId | undefined;
        if (event !== undefined) {
          this.done.set(event, "sends");
        }
      }
    }
  }

  sendTo(_key: string, packets: readonly Uint8Array[]): void {
    const reassembler = new Frame.Reassembler();
    for (const packet of packets) {
      const bytes = reassembler.push(packet);
      const message = bytes === null ? null : decodeMessage(bytes);
      if (message?.type === "wantBlob") {
        this.askedForBlob = true;
      } else if (message?.type === "read") {
        this.marks.push(...message.marks);
      }
    }
  }

  markRead(): void {
    this.reads++;
  }
  setName(): void {}
  setStatusMessage(): void {}
  setStatus(): void {}
  accept(): void {}
  decline(): void {}
  remove(): void {}
  setMute(): void {}
  befriend(): void {}
  createChat(): null {
    return null;
  }
  joinChat(): null {
    return null;
  }
  joinInvite(): null {
    return null;
  }
  declineInvite(): void {}
  invite(): void {}
  setTopic(): void {}
  setTopicLock(): void {}
  setPrivacy(): void {}
  setPassword(): void {}
  setPeerLimit(): void {}
  setGroupName(): void {}
  setRole(): void {}
  kick(): void {}
  leave(): void {}
  selfKey(): undefined {
    return undefined;
  }
  forgetDevice(): void {}
  changed(): void {}
  fetched(): undefined {
    return undefined;
  }
  fetch(): boolean {
    return true;
  }
  serve(): boolean {
    return false;
  }
  avatarPath(): undefined {
    return undefined;
  }
  sendFileFor(): void {}
  answerFile(): void {}
  setAvatar(): void {}
  callFor(): void {}
}

/** Flush deferred microtasks and timers scheduled by the home. */
function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Determine the conformance outcome string for a device event. */
function outcome(side: HomeSide, profile: Profile, id: EventId): string {
  const done = profile.done.get(id);
  if (done !== undefined) {
    return done;
  }
  if (profile.askedForBlob) {
    return "fetches";
  }
  const store = side.home.store;
  for (const other of store.ids) {
    const c = store.lookup(other)?.content;
    if (c?.type === "refused" && c.event === id) {
      return "refused";
    }
  }
  if (store.lookup(id)?.graph === accountGraph(side.home.account)) {
    return "kept";
  }
  return store.member(id) ? "waits" : "dropped";
}

/** Send session messages from the device to the home. */
function send(side: HomeSide, messages: readonly SessionMessage[]): void {
  for (const packet of messages.flatMap((m) => Frame.frames(encodeMessage(m)))) {
    side.packet(KEYS["device"]!, packet);
  }
}

const account = fromHex(cases.keys["me"]!)!;

for (const c of cases.homes) {
  test(c.name, async () => {
    const store = new Store(new MemoryStorage());
    let profile = new Profile(store, false);
    let side = new HomeSide(account, store, profile, nodeFiles, "home", () => INFO);
    side.begin();
    // These "gone" groups represent previously joined chats that Tox no longer has.
    for (const id of cases.home.gone) {
      side.home.write(accountGraph(publicKey(account)), {
        type: "fact",
        subject: { type: "chat", chat: { kind: "group", id } },
        value: { type: "joined", joined: true },
      });
    }
    side.named(KEYS["device"]!, "phone");
    side.online(KEYS["device"]!, true);
    send(side, [HELLO, { type: "events", events: c.events.map((e) => fromHex(e.bytes)!) }]);
    await settled();
    const ids = c.events.map((e) => idOf(fromHex(e.bytes)!));
    const last = ids[ids.length - 1]!;

    if (c.away === undefined) {
      assert.equal(outcome(side, profile, last), expected(c.outcome));
      return;
    }
    assert.equal(outcome(side, profile, last), expected(c.away));
    // Simulate a home restart with all chats rejoined.
    side.stop();
    profile = new Profile(store, true);
    side = new HomeSide(account, store, profile, nodeFiles, "home", () => INFO);
    side.reconcileSoon();
    await settled();
    profile.reconnected();
    assert.equal(outcome(side, profile, last), expected(c.outcome));
  });
}

test("a home starts with a stored event it can't read, and logs it", () => {
  const store = new Store(new MemoryStorage());
  const bad = new Uint8Array([0xc1]);
  store.addEvent(idOf(bad), bad);
  const profile = new Profile(store, false);
  new HomeSide(account, store, profile, nodeFiles, "home", () => INFO);
  assert.equal(profile.logged.length, 1);
});

/** Start a home from `store` and connect the device. The chats with friends are unread. */
function started(store: Store): { side: HomeSide; profile: Profile } {
  const profile = new Profile(store, false);
  profile.unread = 1;
  const side = new HomeSide(account, store, profile, nodeFiles, "home", () => INFO);
  side.named(KEYS["device"]!, "phone");
  side.online(KEYS["device"]!, true);
  send(side, [HELLO]);
  return { side, profile };
}

const friend: ChatRef = { key: cases.home.friends[0]!.toUpperCase(), chatKind: "friend" };
const message = { time: 0, outgoing: false, action: false, text: "cat.png", delivered: true };
const arrivals: Record<string, (side: HomeSide, store: Store) => void> = {
  message: (side, store) => side.received(friend, store.add(friend.key, message)),
  file: (side, store) => {
    const file = { size: 1, state: "offered", done: 0 } as const;
    side.file(friend, store.add(friend.key, { ...message, file }));
  },
  "missed call": (side, store) => {
    const call = { video: false, outcome: "missed", seconds: 0 } as const;
    side.called(friend, store.add(friend.key, { ...message, call }));
  },
};

for (const [what, arrives] of Object.entries(arrivals)) {
  test(`the home and its devices agree on whether a ${what} was read`, async () => {
    const store = new Store(new MemoryStorage());
    for (const arrival of [arrivals["message"]!, arrives]) {
      const { side } = started(store);
      arrival(side, store);
      side.stop();
    }

    // The device doesn't know about the second message yet.
    const home = started(store);
    const events = home.side.home.store.byRank(
      friendGraph(publicKey(account), publicKey(fromHex(friend.key)!))
    );
    const marks = events.map(([event, { graph, rank }]) => ({ graph, rank, event }));
    send(home.side, [{ type: "read", marks: [marks[0]!] }]);
    assert.equal(home.profile.reads, 0);

    // Tell the device when the user reads the chat here.
    home.profile.unread = 0;
    await settled();
    home.side.stop();
    const unread = marks[1]!;
    assert.ok(home.profile.marks.some((m) => m.rank >= unread.rank));
    // Remember this after a restart.
    const again = started(store);
    again.side.stop();
    assert.ok(again.profile.marks.some((m) => m.rank >= unread.rank));
    // A device that knows everything can mark the chat read.
    const last = { ...marks.at(-1)!, rank: marks.at(-1)!.rank + 1 };
    send(again.side, [{ type: "read", marks: [last] }]);
    assert.equal(again.profile.reads, 1);
  });
}
