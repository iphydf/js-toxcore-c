import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Tox } from "js-toxcore-c";
import { PairingLink } from "js-toxcore-c/sync";

import { LinkedSession } from "../src/linked.ts";
import { LocalSession, type Device, type Message } from "../src/session.ts";
import { Store } from "../src/store.ts";
import { parseToxId } from "../src/toxId.ts";
import { FakePlatform, MemoryStorage, until } from "./util.ts";

const options = { localDiscoveryEnabled: false, ipv6Enabled: false };

/** Create a local profile that bootstraps against `node` once available. */
function local(
  node: () => Tox | undefined,
  opened: (tox: Tox) => void = () => {},
  platform = new FakePlatform()
): LocalSession {
  return new LocalSession(
    new Store(new MemoryStorage()),
    {
      open: (settings) => {
        const tox = new Tox({ ...settings, ...options });
        opened(tox);
        return tox;
      },
      bootstrap: (tox) => {
        const n = node();
        if (n !== undefined && n !== tox) {
          tox.bootstrap("127.0.0.1", n.udpPort, n.dhtId);
        }
      },
    },
    platform
  );
}

/** Set up a home session paired with an online friend (Bob). */
async function homeWithFriend(): Promise<{
  home: LocalSession;
  bob: LocalSession;
  homeTox: () => Tox;
  bobKey: string;
  homeKey: string;
  bobPlatform: FakePlatform;
}> {
  let homeTox: Tox | undefined;
  const home = local(
    () => homeTox,
    (tox) => (homeTox = tox)
  );
  const bobPlatform = new FakePlatform();
  const bob = local(() => homeTox, undefined, bobPlatform);
  bob.addFriend(parseToxId(home.snapshot().address)!, "hi");
  const { requests } = await until(home, (s) => s.requests.length === 1);
  const bobKey = requests[0]!.publicKey;
  home.accept(bobKey);
  await until(bob, (s) => s.contacts[0]?.connection !== "NONE");
  const homeKey = home.snapshot().address.slice(0, 64);
  return { home, bob, homeTox: () => homeTox!, bobKey, homeKey, bobPlatform };
}

/** Pair a new linked device with `home` and wait for the initial sync to complete. */
async function pair(
  home: LocalSession,
  homeTox: () => Tox,
  platform = new FakePlatform()
): Promise<LinkedSession> {
  home.addDevice();
  const pairing = PairingLink.parse(home.snapshot().home!.pairing!)!;
  const store = new Store(new MemoryStorage());
  store.saveLink({ home: pairing.address, code: pairing.code, since: 0 });
  const device = new LinkedSession(
    store,
    {
      open: (settings) => new Tox({ ...settings, ...options }),
      bootstrap: (tox) => tox.bootstrap("127.0.0.1", homeTox().udpPort, homeTox().dhtId),
    },
    platform
  );
  await until(device, (s) => s.linked?.connected === true);
  return device;
}

test("a device pairs with a home, sees its chats from before, and writes through it", async () => {
  const { home, bob, homeTox, bobKey, homeKey } = await homeWithFriend();
  using _home = home;
  using _bob = bob;
  bob.chat(homeKey)!.send("from before the device");
  await until(home.chat(bobKey)!, (s) => s.messages.length === 1);
  using device = await pair(home, homeTox);

  // Verify that the linked device synced the friend and prior chat history.
  await until(device, (s) => s.linked?.connected === true && s.contacts.length === 1);
  assert.equal(device.snapshot().contacts[0]!.publicKey, bobKey);
  const chat = device.chat(bobKey)!;
  chat.loadOlder();
  await until(chat, (s) => s.messages.some((m) => m.text === "from before the device"));

  // Verify that the home tracks the device separately from normal contacts.
  const devices = (await until(home, (s) => s.home?.devices.length === 2)).home!.devices;
  assert.deepEqual(
    devices.map((d) => d.self),
    [true, false]
  );
  assert.deepEqual(
    home.snapshot().contacts.map((c) => c.publicKey),
    [bobKey]
  );
  assert.equal(home.snapshot().home!.pairing, null);

  // Verify bidirectional messaging between the linked device and Bob via the home.
  chat.send("from the device");
  const bobChat = bob.chat(homeKey)!;
  await until(bobChat, (s) => s.messages.some((m) => m.text === "from the device"));
  await until(
    chat,
    (s) => s.messages.find((m) => m.text === "from the device")?.delivered === true
  );
  bobChat.send("to the device");
  await until(chat, (s) => s.messages.some((m) => m.text === "to the device"));

  // Once removed, the device should stop receiving new messages.
  home.removeDevice(devices[1]!.key);
  assert.equal(home.snapshot().home!.devices.length, 1);
  bobChat.send("after the device");
  await until(home.chat(bobKey)!, (s) => s.messages.some((m) => m.text === "after the device"));
});

test("a device answers a group invite through the home, and chats in the group", async () => {
  const { home, bob, homeTox, homeKey } = await homeWithFriend();
  using _home = home;
  using _bob = bob;
  using device = await pair(home, homeTox);

  bob.createGroup("group", "club", "private");
  const chatId = bob.snapshot().groups[0]!.chatId;
  bob.invite(chatId, homeKey);
  const { invites } = await until(device, (s) => s.invites.length === 1);
  assert.equal(invites[0]!.groupName, "club");
  device.join(invites[0]!);
  await until(device, (s) => s.groups.some((g) => g.chatId === chatId && g.name === "club"));

  const bobChat = bob.groupChat(chatId)!;
  await until(bob, (s) => s.groups[0]!.peers.length === 1);
  device.groupChat(chatId)!.send("hello club");
  await until(bobChat, (s) => s.messages.some((m) => m.text === "hello club"));
  bobChat.send("hi device");
  await until(device.groupChat(chatId)!, (s) => s.messages.some((m) => m.text === "hi device"));
});

test("an invite answered on the home leaves the devices", async () => {
  const { home, bob, homeTox, homeKey } = await homeWithFriend();
  using _home = home;
  using _bob = bob;
  using device = await pair(home, homeTox);

  bob.createGroup("group", "club", "private");
  bob.invite(bob.snapshot().groups[0]!.chatId, homeKey);
  await until(device, (s) => s.invites.length === 1);
  home.join(home.snapshot().invites[0]!);
  await until(device, (s) => s.invites.length === 0);
});

test("files go both ways between a device and a friend through the home", async () => {
  const { home, bob, homeTox, bobKey, homeKey } = await homeWithFriend();
  using _home = home;
  using _bob = bob;
  using device = await pair(home, homeTox);
  await until(device, (s) => s.contacts.length === 1);
  const dir = mkdtempSync(join(tmpdir(), "js-tox-files-"));

  const there = new Uint8Array(50_000).map((_, i) => i % 251);
  writeFileSync(`${dir}/there.bin`, there);
  device
    .chat(bobKey)!
    .sendFiles([{ uri: `${dir}/there.bin`, name: "there.bin", size: there.length }]);
  const bobChat = bob.chat(homeKey)!;
  const offered = await until(bobChat, (s) => s.messages.some((m) => m.file?.state === "offered"));
  bobChat.answer(offered.messages.find((m) => m.file !== undefined)!.id, true);
  const got = await until(bobChat, (s) => s.messages.some((m) => m.file?.state === "done"));
  const path = got.messages.find((m) => m.file?.state === "done")!.file!.path!;
  assert.deepEqual(new Uint8Array(readFileSync(path)), there);

  const back = new Uint8Array(30_000).map((_, i) => (i * 7) % 251);
  writeFileSync(`${dir}/back.bin`, back);
  bobChat.sendFiles([{ uri: `${dir}/back.bin`, name: "back.bin", size: back.length }]);
  const chat = device.chat(bobKey)!;
  const incoming = (s: { messages: readonly Message[] }) =>
    s.messages.find((m) => m.text === "back.bin" && !m.outgoing);
  await until(chat, (s) => incoming(s)?.file?.state === "offered");
  chat.answer(incoming(chat.snapshot())!.id, true);
  const done = await until(chat, (s) => incoming(s)?.file?.state === "done");
  assert.deepEqual(new Uint8Array(readFileSync(incoming(done)!.file!.path!)), back);
});

test("a friend's avatar reaches the device, and the device sets the account's", async () => {
  const { home, bob, homeTox, bobKey } = await homeWithFriend();
  using _home = home;
  using _bob = bob;
  using device = await pair(home, homeTox);

  const bobPicture = new Uint8Array(2_000).map((_, i) => i % 13);
  bob.setAvatar(bobPicture);
  const { contacts } = await until(device, (s) => s.contacts[0]?.avatar !== undefined);
  assert.equal(contacts[0]!.publicKey, bobKey);
  assert.deepEqual(new Uint8Array(readFileSync(contacts[0]!.avatar!)), bobPicture);

  const mine = new Uint8Array(3_000).map((_, i) => i % 17);
  device.setAvatar(mine);
  const { avatar } = await until(home, (s) => s.avatar !== undefined);
  assert.deepEqual(new Uint8Array(readFileSync(avatar!)), mine);
});

test("a device answers and places calls with a friend through the home", async () => {
  const { home, bob, homeTox, bobKey, homeKey, bobPlatform } = await homeWithFriend();
  using _home = home;
  using _bob = bob;
  const devicePlatform = new FakePlatform();
  using device = await pair(home, homeTox, devicePlatform);
  await until(device, (s) => s.contacts.length === 1);
  const chat = device.chat(bobKey)!;
  const notes = () => chat.snapshot().messages.filter((m) => m.call !== undefined).length;

  bob.placeCall(homeKey, false);
  const ringing = await until(device, (s) => s.call?.phase === "ringing");
  assert.equal(ringing.call!.key, bobKey);
  device.answerCall(false);
  await until(device, (s) => s.call?.phase === "active");
  await until(bob, (s) => s.call?.phase === "active");
  assert.equal(home.snapshot().call?.phase, "elsewhere");
  // Check that audio frames from Bob are relayed to the linked device.
  for (let i = 0; i < 100 && devicePlatform.played === 0; i++) {
    bobPlatform.microphone?.(new Int16Array(960));
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(devicePlatform.played > 0);
  device.hangUp();
  await until(bob, (s) => s.call === null);
  await until(chat, () => notes() === 1);

  device.placeCall(bobKey, false);
  await until(bob, (s) => s.call?.phase === "ringing");
  bob.answerCall(false);
  await until(device, (s) => s.call?.phase === "active");
  bob.hangUp();
  await until(device, (s) => s.call === null);
  await until(chat, () => notes() === 2);
  assert.deepEqual(
    chat.snapshot().messages.flatMap((m) => (m.call === undefined ? [] : [m.call.outcome])),
    ["answered", "answered"]
  );
});

test("devices say what they are, and see when the others were last online", async () => {
  const { home, bob, homeTox, homeKey } = await homeWithFriend();
  using _home = home;
  using _bob = bob;
  using phone = await pair(home, homeTox);
  const described = { app: "JS Tox", host: "Test", os: "Test OS" };
  let tablet: Device;
  {
    using _tablet = await pair(home, homeTox);

    // Check that every device (including the home) publishes its device info.
    const { devices } = (
      await until(
        home,
        (s) => s.home?.devices.length === 3 && s.home.devices.every((d) => d.info !== null)
      )
    ).home!;
    assert.deepEqual(
      devices.map((d) => d.info && { app: d.info.app, host: d.info.host, os: d.info.os }),
      [described, described, described]
    );
    // All devices should list this account; only the home should set `home: true`.
    assert.deepEqual(
      devices.map((d) => d.info!.accounts.map((a) => [a.account, a.home])),
      devices.map((d) => [[homeKey.toLowerCase(), d.home]])
    );
    const { linked } = await until(
      phone,
      (s) => s.linked?.devices.length === 3 && s.linked.devices.every((d) => d.info !== null)
    );
    tablet = linked!.devices.find((d) => !d.self && !d.home)!;
  }

  // Once the tablet disconnects, the home should report the last-online time to the phone.
  const { lastOnline } = (
    await until(phone, (s) =>
      s.linked!.devices.some((d) => d.key === tablet.key && d.lastOnline !== null)
    )
  ).linked!.devices.find((d) => d.key === tablet.key)!;
  assert.ok(Math.abs(lastOnline! - Date.now()) < 60_000);
  assert.equal(home.snapshot().home!.devices.find((d) => d.key === tablet.key)!.online, false);
});
