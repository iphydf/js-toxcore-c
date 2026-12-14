import { performance } from "node:perf_hooks";

import { AccountState } from "../../src/sync/account.ts";
import { encodeEvent } from "../../src/sync/event.ts";
import type { Content } from "../../src/sync/event.ts";
import { accountGraph, friendGraph, hex } from "../../src/sync/ids.ts";
import type { EventId, GraphId, PublicKey } from "../../src/sync/ids.ts";
import { encodeMessage, HELLO } from "../../src/sync/protocol.ts";
import type { SessionMessage } from "../../src/sync/protocol.ts";
import { Replica } from "../../src/sync/replica.ts";
import * as Session from "../../src/sync/session.ts";
import { EventStore } from "../../src/sync/store.ts";

type Tier = "Small" | "Medium" | "Large";
const TIERS: readonly Tier[] = ["Small", "Medium", "Large"];

const enc = new TextEncoder();

function key32(tag: number, n: number): string {
  const b = new Uint8Array(32);
  b[0] = tag;
  b[1] = Math.floor(n / 256);
  b[2] = n % 256;
  return hex(b);
}

const pkOf = (tag: number, n: number): PublicKey => key32(tag, n) as PublicKey;
const homePk = pkOf(0x01, 0);
const acctG = accountGraph(homePk);
const friendG = (i: number): GraphId => friendGraph(homePk, pkOf(0x10, i));
const devPk = (i: number): PublicKey => pkOf(0x30, i);

function buildHome(nAcct: number, nChats: number, nMsgs: number): EventStore {
  const store = new EventStore();
  for (let i = 0; i < nAcct; i++) {
    let c: Content;
    switch (i % 4) {
      case 0:
        c = { type: "fact", subject: { type: "account" }, value: { type: "name", name: `User ${i}` } };
        break;
      case 1:
        c = {
          type: "fact",
          subject: { type: "friend", pk: pkOf(0x10, i % Math.max(1, nChats)) },
          value: { type: "name", name: `Friend ${i}` },
        };
        break;
      case 2:
        c = {
          type: "readUpTo",
          graph: friendG(i % Math.max(1, nChats)),
          event: key32(0x40, i) as EventId,
          rank: i,
        };
        break;
      default:
        c = {
          type: "fact",
          subject: { type: "account" },
          value: { type: "statusMessage", message: `Status ${i}` },
        };
    }
    store.create(acctG, homePk, i + 1, c);
  }
  for (let c = 0; c < nChats; c++) {
    const g = friendG(c);
    const fp = pkOf(0x10, c);
    for (let m = 0; m < nMsgs; m++) {
      const author = m % 2 === 0 ? homePk : fp;
      const msg = enc.encode(`chat-${c}-msg-${m}-payload`);
      const content: Content =
        m % 2 === 0
          ? { type: "send", sender: "Me", message: msg, kind: "normal" }
          : { type: "received", from: null, sender: "Friend", message: msg, kind: "normal" };
      store.create(g, author, 1000 + c * 10000 + m, content);
    }
  }
  return store;
}

interface Metrics {
  wireBytes: number;
  maxMsg: number;
  rounds: number;
  eventsSent: number;
}

function converse(home: EventStore, replica: Replica, start: SessionMessage[]): Metrics {
  let toReplica = start;
  const m: Metrics = { wireBytes: 0, maxMsg: 0, rounds: 0, eventsSent: 0 };
  const record = (msg: SessionMessage) => {
    const len = encodeMessage(msg).length;
    m.wireBytes += len;
    if (len > m.maxMsg) m.maxMsg = len;
    if (msg.type === "events") m.eventsSent += msg.events.length;
  };
  for (let r = 0; r < 2000; r++) {
    if (toReplica.length === 0) break;
    m.rounds++;
    const next: SessionMessage[] = [];
    for (const msg of toReplica) {
      record(msg);
      for (const rep of replica.received(msg)) {
        record(rep);
        if (rep.type === "events") {
          for (const b of rep.events) home.insert(b);
        } else {
          next.push(...Session.answer(home, rep));
        }
      }
    }
    toReplica = next;
  }
  return m;
}

function runFreshPair(tier: Tier): [Metrics, string] {
  const [na, nc, nm] = tier === "Small" ? [10, 5, 20] : tier === "Medium" ? [200, 40, 80] : [1000, 100, 100];
  const home = buildHome(na, nc, nm);
  const rep = Replica.of(devPk(1), homePk, new EventStore());
  const m = converse(home, rep, [HELLO, Session.summary(home)]);
  const ok = rep.caughtUp && home.countIn(acctG) === rep.kept!.countIn(acctG);
  return [m, ok ? "OK" : "FAIL"];
}

function runReconnectDelta(tier: Tier): [Metrics, string] {
  const [nc, nm, delta] = tier === "Small" ? [10, 30, 5] : tier === "Medium" ? [50, 80, 20] : [200, 100, 50];
  const home = buildHome(20, nc, nm);
  const rep = Replica.of(devPk(1), homePk, new EventStore());
  converse(home, rep, [HELLO, Session.summary(home)]);
  rep.offline();
  for (let i = 0; i < delta; i++) {
    home.create(friendG(0), pkOf(0x10, 0), 900_000 + i, {
      type: "received",
      from: null,
      sender: "Friend",
      message: enc.encode(`new-${i}`),
      kind: "normal",
    });
  }
  const m = converse(home, rep, [HELLO, Session.summary(home)]);
  const ok = rep.caughtUp && m.eventsSent <= delta + 5;
  return [m, ok ? "OK" : "FAIL"];
}

function runDiamondDag(tier: Tier): [Metrics, string] {
  const depth = tier === "Small" ? 30 : tier === "Medium" ? 150 : 500;
  const g = friendG(0);
  const dp = devPk(1);
  const home = new EventStore();
  let [prev] = home.create(g, homePk, 1, { type: "send", sender: "Me", message: enc.encode("root"), kind: "normal" });
  for (let i = 0; i < depth; i++) {
    const t = 2 + i * 3;
    const pr = home.lookup(prev)!.rank;
    const lId = home.insert(encodeEvent({ graph: g, author: homePk, parents: [prev], rank: pr + 1, time: t, content: { type: "send", sender: "Me", message: enc.encode(`L${i}`), kind: "normal" } })) as EventId;
    const rId = home.insert(encodeEvent({ graph: g, author: dp, parents: [prev], rank: pr + 1, time: t + 1, content: { type: "send", sender: "Dev1", message: enc.encode(`R${i}`), kind: "normal" } })) as EventId;
    prev = home.insert(encodeEvent({ graph: g, author: homePk, parents: [lId, rId], rank: pr + 2, time: t + 2, content: { type: "send", sender: "Me", message: enc.encode(`M${i}`), kind: "normal" } })) as EventId;
  }
  const expected = 1 + 3 * depth;
  const walked = home.ancestors([prev], expected + 10);
  const ordered = home.displayOrder(g);
  const rep = Replica.of(dp, homePk, new EventStore());
  const m = converse(home, rep, [HELLO, Session.summary(home)]);
  const ok = rep.caughtUp && walked.length === expected - 1 && ordered.length === expected;
  return [m, ok ? "OK" : "FAIL"];
}

function runColdFold(tier: Tier): [Metrics, string] {
  const [na, nc, nm] = tier === "Small" ? [200, 10, 80] : tier === "Medium" ? [2000, 20, 400] : [10000, 40, 1000];
  const src = buildHome(na, nc, nm);
  const raw: Uint8Array[] = [];
  for (const g of src.graphIds) {
    for (const [id] of src.displayOrder(g)) {
      const b = src.bytesOf(id);
      if (b !== undefined) raw.push(b);
    }
  }
  const reloaded = new EventStore();
  for (const b of raw) reloaded.insert(b);
  const acct = AccountState.of(acctG, reloaded);
  let chatOrders = 0;
  for (let c = 0; c < nc; c++) chatOrders += reloaded.displayOrder(friendG(c)).length;
  const ok = acct.facts.all().length === AccountState.of(acctG, src).facts.all().length && chatOrders === nc * nm;
  const totalBytes = raw.reduce((a, b) => a + b.length, 0);
  return [{ wireBytes: totalBytes, maxMsg: 0, rounds: 1, eventsSent: raw.length }, ok ? "OK" : "FAIL"];
}

console.log("| scenario | tier | wire_bytes | max_msg | rounds | events | time_ms | status |");
console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |");
const scenarios: readonly [string, (t: Tier) => [Metrics, string]][] = [
  ["fresh-pair", runFreshPair],
  ["reconnect-delta", runReconnectDelta],
  ["diamond-dag", runDiamondDag],
  ["cold-fold", runColdFold],
];
for (const [name, fn] of scenarios) {
  for (const tier of TIERS) {
    const t0 = performance.now();
    const [m, status] = fn(tier);
    const ms = performance.now() - t0;
    console.log(`| ${name} | ${tier} | ${m.wireBytes} | ${m.maxMsg} | ${m.rounds} | ${m.eventsSent} | ${ms.toFixed(1)} | ${status} |`);
  }
}
