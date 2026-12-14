import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  accountGraph,
  decodeMessage,
  encodeMessage,
  Frame,
  fromHex,
  HELLO,
  idOf,
  publicKey,
  type EventId,
} from "js-toxcore-c/sync";

import type { ChatRef } from "../src/conversations.ts";
import { HomeSide, type HomeHost } from "../src/homeside.ts";
import type { Contact, GroupContact, SessionState } from "../src/model.ts";
import { defaultSettings, Store, type Recipient } from "../src/store.ts";
import { MemoryStorage, nodeFiles } from "./util.ts";

/** The shared home cases. See conformance/README.md. */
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

/** JS Tox shares no files in groups. */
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
 * A home profile in the chats of the cases. Device messages to away chats
 * wait in the chat, as in the app.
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
      contacts: cases.home.friends.map((key) => contact(key.toUpperCase())),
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

  /** Send the waiting messages once the home is back in its chats. */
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
      }
    }
  }

  markRead(): void {}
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

/** Wait for the work that the home put off to the end of the turn. */
function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Get the outcome of a device event. */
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

for (const c of cases.homes) {
  test(c.name, async () => {
    const store = new Store(new MemoryStorage());
    const account = fromHex(cases.keys["me"]!)!;
    let profile = new Profile(store, false);
    let side = new HomeSide(account, store, profile, nodeFiles, "home", () => INFO);
    side.begin();
    // Gone groups are account chats that Tox lost.
    for (const id of cases.home.gone) {
      side.home.write(accountGraph(publicKey(account)), {
        type: "fact",
        subject: { type: "chat", chat: { kind: "group", id } },
        value: { type: "joined", joined: true },
      });
    }
    side.named(KEYS["device"]!, "phone");
    side.online(KEYS["device"]!, true);
    const send = (messages: Parameters<typeof encodeMessage>[0][]): void => {
      for (const packet of messages.flatMap((m) => Frame.frames(encodeMessage(m)))) {
        side.packet(KEYS["device"]!, packet);
      }
    };
    send([HELLO, { type: "events", events: c.events.map((e) => fromHex(e.bytes)!) }]);
    await settled();
    const ids = c.events.map((e) => idOf(fromHex(e.bytes)!));
    const last = ids[ids.length - 1]!;

    if (c.away === undefined) {
      assert.equal(outcome(side, profile, last), expected(c.outcome));
      return;
    }
    assert.equal(outcome(side, profile, last), expected(c.away));
    // Restart the home with all chats back.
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
  new HomeSide(fromHex(cases.keys["me"]!)!, store, profile, nodeFiles, "home", () => INFO);
  assert.equal(profile.logged.length, 1);
});
