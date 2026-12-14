import assert from "node:assert/strict";
import { test } from "node:test";

import { eventId, graphId } from "js-toxcore-c/sync";

import { Store } from "../src/store.ts";
import { MemoryStorage } from "./util.ts";

test("a linked profile forgets events from before options were arrays, keeping the link", () => {
  const storage = new MemoryStorage();
  const link = { home: "AA".repeat(38), code: null, since: 1 };
  storage.set("link", JSON.stringify(link));
  storage.set("event.01", Uint8Array.of(1).buffer);
  storage.set("profile", Uint8Array.of(2).buffer);

  const store = new Store(storage);
  assert.deepEqual(store.events(), []);
  assert.deepEqual(store.link, link);
  assert.deepEqual(store.profile, Uint8Array.of(2));

  // Newly written events should persist across reloads.
  const id = eventId(Uint8Array.of(2));
  store.addEvent(id, Uint8Array.of(3));
  assert.deepEqual(new Store(storage).events(), [[id, Uint8Array.of(3)]]);
});

test("a chat keeps its latest read mark", () => {
  const storage = new MemoryStorage();
  const graph = graphId(Uint8Array.of(1));
  const mark = (rank: number, event: number) => ({
    graph,
    rank,
    event: eventId(Uint8Array.of(event)),
  });
  for (const m of [mark(2, 1), mark(1, 3), mark(2, 2), mark(2, 1)]) {
    new Store(storage).addReadMark(m);
  }
  assert.deepEqual(new Store(storage).readMarks(), [mark(2, 2)]);
});
