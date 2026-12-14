import assert from "node:assert/strict";
import { test } from "node:test";

import { EventStore, friendGraph, publicKey } from "../../src/sync.ts";

test("restoring kept events with their IDs gives the same store as inserting them", () => {
  const me = publicKey(new Uint8Array(32).fill(1));
  const graph = friendGraph(me, publicKey(new Uint8Array(32).fill(2)));
  const source = new EventStore();
  const kept = [1, 2, 3].map((n) =>
    source.create(graph, me, n, { type: "notice", text: `note ${n}` })
  );

  const inserted = new EventStore();
  const restored = new EventStore();
  // Add the children first. The parents then fill gaps.
  for (const [id, bytes] of [...kept].reverse()) {
    inserted.insert(bytes);
    restored.restore(id, bytes);
  }
  assert.deepEqual(restored.headsOf(graph), inserted.headsOf(graph));
  assert.deepEqual(restored.idsIn(graph), inserted.idsIn(graph));
  assert.deepEqual(restored.frontier(graph), []);
  assert.equal(restored.byteCount, inserted.byteCount);
});
