import assert from "node:assert/strict";
import { test } from "node:test";

import { DecodeError, EventStore, friendGraph, publicKey } from "../../src/sync.ts";

test("restoring kept events with their IDs gives the same store as inserting them", () => {
  const me = publicKey(new Uint8Array(32).fill(1));
  const graph = friendGraph(me, publicKey(new Uint8Array(32).fill(2)));
  const source = new EventStore();
  const kept = [1, 2, 3].map((n) =>
    source.create(graph, me, n, { type: "notice", text: `note ${n}` })
  );

  const inserted = new EventStore();
  const restored = new EventStore();
  // Insert children before their parents so that the parents fill the resulting gaps.
  for (const [id, bytes] of [...kept].reverse()) {
    inserted.insert(bytes);
    restored.restore(id, bytes);
  }
  assert.deepEqual(restored.headsOf(graph), inserted.headsOf(graph));
  assert.deepEqual(restored.idsIn(graph), inserted.idsIn(graph));
  assert.deepEqual(restored.frontier(graph), []);
  assert.equal(restored.byteCount, inserted.byteCount);
});

test("an event that can't be read comes back as an error, and the store goes on", () => {
  const me = publicKey(new Uint8Array(32).fill(1));
  const graph = friendGraph(me, publicKey(new Uint8Array(32).fill(2)));
  const source = new EventStore();
  const [id, bytes] = source.create(graph, me, 1, { type: "notice", text: "note" });

  const store = new EventStore();
  assert.ok(store.restore(id, new Uint8Array([0xc1])) instanceof DecodeError);
  assert.ok(store.insert(new Uint8Array([0xc1])) instanceof DecodeError);
  assert.equal(store.restore(id, bytes), undefined);
  assert.deepEqual(store.idsIn(graph), [id]);
});
