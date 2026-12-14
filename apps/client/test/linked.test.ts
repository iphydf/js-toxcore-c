import assert from "node:assert/strict";
import { test } from "node:test";

import { Tox } from "js-toxcore-c";
import { friendGraph, MsgPack, PairingLink, publicKey, type Event } from "js-toxcore-c/sync";

import { LinkedSession } from "../src/linked.ts";
import { HeldAccounts } from "../src/profiles.ts";
import { Store } from "../src/store.ts";
import { TestHome } from "./home.ts";
import { FakePlatform, MemoryStorage, until } from "./util.ts";

const bob = publicKey(new Uint8Array(32).fill(2));

/** Create a linked profile that bootstraps directly against the local `TestHome`. */
function link(store: Store, home: TestHome, platform = new FakePlatform()): LinkedSession {
  if (store.link === undefined) {
    const pairing = PairingLink.parse(home.link)!;
    store.saveLink({ home: pairing.address, code: pairing.code, since: 0 });
  }
  return new LinkedSession(
    store,
    {
      open: (options) => new Tox({ ...options, localDiscoveryEnabled: false, ipv6Enabled: false }),
      bootstrap: (tox) => tox.bootstrap("127.0.0.1", home.tox.udpPort, home.tox.dhtId),
    },
    platform
  );
}

/** Poll until `home` receives a device event matching `check`. */
async function arrived(home: TestHome, check: (e: Event) => boolean): Promise<Event> {
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      const event = home.fromDevice.find(check);
      if (event !== undefined) {
        clearInterval(poll);
        resolve(event);
      }
    }, 50);
  });
}

test("a linked profile pairs with the home and shows the account's chats", async () => {
  using home = new TestHome();
  home.write(home.graph, { type: "wantFriend", pk: bob, requestMessage: null, nospam: null });
  home.write(home.graph, {
    type: "fact",
    subject: { type: "friend", pk: bob },
    value: { type: "name", name: "Bob" },
  });

  const platform = new FakePlatform();
  using session = link(new Store(new MemoryStorage()), home, platform);
  const paired = await until(session, (s) => s.contacts.length === 1);
  assert.equal(paired.contacts[0]!.name, "Bob");
  assert.equal(paired.linked?.code, null);
  assert.equal(paired.linked?.connected, true);

  home.write(friendGraph(home.key, bob), {
    type: "received",
    from: null,
    sender: "Bob",
    message: MsgPack.utf8("hi"),
    kind: "normal",
  });
  const state = await until(session, (s) => s.contacts[0]?.last?.text === "hi");
  assert.equal(state.contacts[0]!.unread, 1);
  assert.deepEqual(platform.notifications, ["hi"]);
});

test("a message from a linked profile goes through the home", async () => {
  using home = new TestHome();
  home.write(home.graph, { type: "wantFriend", pk: bob, requestMessage: null, nospam: null });
  using session = link(new Store(new MemoryStorage()), home);
  await until(session, (s) => s.linked?.connected === true && s.contacts.length === 1);

  const chat = session.chat(bob.toUpperCase())!;
  chat.send("hello");
  const { messages } = await until(chat, (s) => s.messages[0]?.delivered === true);
  assert.equal(messages[0]!.text, "hello");
  assert.equal(messages[0]!.outgoing, true);
  assert.ok(home.fromDevice.some((e) => e.content.type === "send"));

  session.setName("Alice");
  await until(session, (s) => s.name === "Alice");
});

test("a linked profile shows the chats it has after a restart, while the home is away", async () => {
  const store = new Store(new MemoryStorage());
  {
    using home = new TestHome();
    home.write(home.graph, { type: "wantFriend", pk: bob, requestMessage: null, nospam: null });
    using session = link(store, home);
    await until(session, (s) => s.contacts.length === 1);
  }
  using home = new TestHome();
  using session = link(store, home);
  assert.equal(session.snapshot().contacts[0]?.publicKey, bob.toUpperCase());
  assert.equal(session.snapshot().linked?.connected, false);
});

test("reading a chat on a linked profile tells the home", async () => {
  using home = new TestHome();
  home.write(home.graph, { type: "wantFriend", pk: bob, requestMessage: null, nospam: null });
  home.write(friendGraph(home.key, bob), {
    type: "received",
    from: null,
    sender: "Bob",
    message: MsgPack.utf8("hi"),
    kind: "normal",
  });
  const store = new Store(new MemoryStorage());
  {
    using session = link(store, home);
    await until(session, (s) => s.contacts[0]?.unread === 1);

    const close = session.chat(bob.toUpperCase())!.open();
    await until(session, (s) => s.contacts[0]?.unread === 0);
    close();
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (home.readFromDevice.some((m) => m.graph === friendGraph(home.key, bob))) {
          clearInterval(poll);
          resolve();
        }
      }, 50);
    });
  }
  // The profile remembers this after a restart.
  using session = link(store, home);
  assert.equal(session.snapshot().contacts[0]?.unread, 0);
});

test("a linked profile describes itself to the home", async () => {
  using home = new TestHome();
  using session = link(new Store(new MemoryStorage()), home);
  const event = await arrived(home, (e) => e.content.type === "deviceInfo");
  const info = {
    app: "JS Tox",
    host: "Test",
    os: "Test OS",
    // `TestHome` does not set an account name (it remains empty).
    accounts: [{ account: home.key, name: "", home: false }],
  };
  assert.deepEqual(event.content, { type: "deviceInfo", device: event.author, ...info });
  const { linked } = await until(session, (s) => s.linked?.devices.some((d) => d.self) === true);
  assert.deepEqual(linked!.devices.find((d) => d.self)!.info, info);
});

test("a linked profile tells the home about the app's other accounts", async () => {
  const held = new HeldAccounts();
  using home = new TestHome();
  using _session = link(new Store(new MemoryStorage()), home, new FakePlatform(held.of("linked")));
  await arrived(home, (e) => e.content.type === "deviceInfo");

  const work = { account: publicKey(new Uint8Array(32).fill(5)), name: "Work", home: true };
  held.of("work").hold(work);
  const event = await arrived(
    home,
    (e) => e.content.type === "deviceInfo" && e.content.accounts.length === 2
  );
  assert.deepEqual(event.content.type === "deviceInfo" && event.content.accounts, [
    { account: home.key, name: "", home: false },
    work,
  ]);
});
