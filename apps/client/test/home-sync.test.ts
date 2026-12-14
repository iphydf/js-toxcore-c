import assert from "node:assert/strict";
import { test } from "node:test";

import {
  accountGraph,
  decodeMessage,
  encodeMessage,
  EventStore,
  Frame,
  friendGraph,
  HELLO,
  publicKey,
  Replica,
  type Event,
  type EventId,
  type SessionMessage,
} from "js-toxcore-c/sync";

import { Home, PAIRING_MS } from "../src/home.ts";

const me = publicKey(new Uint8Array(32).fill(1));
const device = publicKey(new Uint8Array(32).fill(2));
const bob = publicKey(new Uint8Array(32).fill(3));
const stranger = publicKey(new Uint8Array(32).fill(4));
const text = new TextEncoder().encode("hi");

/** In-memory test harness pairing a `Home` with a `Replica` directly. */
class Linked {
  readonly kept = new Map<EventId, Uint8Array>();
  readonly home: Home;
  readonly replica = Replica.of(device, me, new EventStore());
  /** Device events accepted by the home. */
  readonly taken: Event[] = [];
  #toDevice: Uint8Array[] = [];
  #toHome: Uint8Array[] = [];
  readonly #fromHome = new Frame.Reassembler();

  constructor() {
    this.home = new Home(
      me,
      new EventStore(),
      (id, bytes) => this.kept.set(id, bytes),
      (_, packets) => this.#toDevice.push(...packets)
    );
    this.home.write(accountGraph(me), { type: "device", pk: device, name: "phone" });
    this.home.write(accountGraph(me), {
      type: "wantFriend",
      pk: bob,
      requestMessage: null,
      nospam: null,
    });
  }

  /** Connect the device and pump packets until both sides are idle. */
  connect(): void {
    this.home.online(device);
    this.send([HELLO]);
  }

  /** Send session messages from the device and pump packets until both sides are idle. */
  send(messages: readonly SessionMessage[]): void {
    this.#toHome.push(...messages.flatMap((m) => Frame.frames(encodeMessage(m))));
    for (let rounds = 0; this.#toHome.length > 0 || this.#toDevice.length > 0; ++rounds) {
      assert.ok(rounds < 100, "the home and the device never get quiet");
      for (const packet of this.#toHome.splice(0)) {
        this.taken.push(...this.home.received(device, packet).events.map(([, e]) => e));
      }
      for (const packet of this.#toDevice.splice(0)) {
        const bytes = this.#fromHome.push(packet);
        const message = bytes === null ? null : decodeMessage(bytes);
        if (message !== null) {
          this.#toHome.push(
            ...this.replica.received(message).flatMap((m) => Frame.frames(encodeMessage(m)))
          );
        }
      }
    }
  }

  /** Write an event on the device and send it to the home. */
  author(event: Pick<Event, "graph" | "content">): EventId {
    const authored = this.replica.author(event.graph, 0, event.content);
    this.send(authored.messages);
    return authored.id;
  }
}

test("a device in session gets the account's events, and new ones as the home writes them", () => {
  const linked = new Linked();
  linked.connect();
  assert.ok(linked.replica.inSession);
  assert.equal(linked.replica.kept?.count, 2);

  linked.home.write(friendGraph(me, bob), {
    type: "received",
    from: null,
    sender: "Bob",
    message: text,
    kind: "normal",
  });
  linked.send([]);
  assert.equal(linked.replica.kept?.countIn(friendGraph(me, bob)), 1);
  assert.equal(linked.kept.size, 3);
});

// Tox also reports a device as online when it switches between TCP and UDP. The
// device may not notice that.
test("a device still gets new events after its connection to the home changed", () => {
  const linked = new Linked();
  linked.connect();
  linked.home.online(device);
  linked.home.write(friendGraph(me, bob), {
    type: "received",
    from: null,
    sender: "Bob",
    message: text,
    kind: "normal",
  });
  linked.send([]);
  assert.equal(linked.replica.kept?.countIn(friendGraph(me, bob)), 1);
});

test("the home takes a device's message to a friend, and drops what a device may not write", () => {
  const linked = new Linked();
  linked.connect();
  const send = { type: "send", sender: "Me", message: text, kind: "normal" } as const;
  const id = linked.author({ graph: friendGraph(me, bob), content: send });
  linked.author({ graph: friendGraph(me, stranger), content: send });
  linked.author({
    graph: accountGraph(me),
    content: { type: "wantFriend", pk: device, requestMessage: null, nospam: null },
  });

  assert.deepEqual(
    linked.taken.map((e) => e.content.type),
    ["send"]
  );
  assert.ok(linked.home.store.member(id));
  assert.ok(linked.kept.has(id));
});

test("the home takes a device's later changes after one for a removed friend", () => {
  const linked = new Linked();
  linked.connect();
  linked.home.write(accountGraph(me), { type: "unwantFriend", pk: bob });
  linked.author({
    graph: accountGraph(me),
    content: {
      type: "clearSetting",
      scope: { type: "conversation", graph: friendGraph(me, bob) },
      kind: 0,
    },
  });
  const name = { type: "wish", subject: { type: "account" }, value: { type: "name", name: "Me" } };
  const id = linked.author({ graph: accountGraph(me), content: name as Event["content"] });
  assert.ok(linked.home.store.member(id));
});

test("the home asks only once for an event that it can't take", () => {
  const linked = new Linked();
  linked.connect();
  // A device can't write facts.
  for (const type of ["fact", "wish"]) {
    const name = { type, subject: { type: "account" }, value: { type: "name", name: "Me" } };
    linked.author({ graph: accountGraph(me), content: name as Event["content"] });
  }
  assert.deepEqual(linked.taken, []);
});

test("a pairing code works once, and only for a while", () => {
  const home = new Home(
    me,
    new EventStore(),
    () => {},
    () => {}
  );
  home.pairWith("00ff", 0);
  assert.equal(home.pairs("pair:0000", 0), false);
  assert.equal(home.pairs("pair:00ff", 0), true);
  assert.equal(home.pairs("pair:00ff", 0), false);

  home.pairWith("00ff", 0);
  assert.equal(home.pairs("pair:00ff", PAIRING_MS + 1), false);
});

test("home and device exchange Read marks without writing ReadUpTo to $account", () => {
  const linked = new Linked();
  const chat = friendGraph(me, bob);
  const id = linked.home.write(chat, {
    type: "received",
    sender: "Bob",
    from: bob,
    message: text,
    kind: "normal",
  });
  linked.connect();
  const beforeAcct = linked.home.store.byRank(accountGraph(me)).length;

  // Device marks chat read via Replica.markRead -> SessionMessage Read.
  const msgs = linked.replica.markRead({ graph: chat, rank: 0, event: id });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.type, "read");
  for (const m of msgs) {
    for (const pkt of Frame.frames(encodeMessage(m))) {
      const taken = linked.home.received(device, pkt);
      if (taken.read.length > 0) {
        assert.deepEqual(taken.read, [{ graph: chat, rank: 0, event: id }]);
      }
    }
  }
  assert.deepEqual(linked.home.readMark(chat), [0, id]);
  assert.equal(linked.home.store.byRank(accountGraph(me)).length, beforeAcct);

  // Home advances read mark -> broadcast to connected device.
  const id2 = linked.home.write(chat, {
    type: "received",
    sender: "Bob",
    from: bob,
    message: text,
    kind: "normal",
  });
  linked.home.markRead([{ graph: chat, rank: 1, event: id2 }]);
  linked.send([]);
  assert.deepEqual(linked.replica.readMarks.get(chat), [1, id2]);
  assert.equal(linked.home.store.byRank(accountGraph(me)).length, beforeAcct);
});
