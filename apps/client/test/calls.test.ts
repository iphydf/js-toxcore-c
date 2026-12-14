import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { type Friend, Tox } from "js-toxcore-c";
import { ToxAV, type ToxAVEvent } from "js-toxcore-c/toxav";

import {
  AVCalls,
  type CallMedia,
  MAX_VIDEO_BIT_RATE,
  MIN_VIDEO_BIT_RATE,
  RAISE_AFTER_MS,
  START_VIDEO_BIT_RATE,
  VideoBitRate,
} from "../src/calls.ts";

test("the video bit rate follows toxav down, and slowly goes up again", () => {
  const rate = new VideoBitRate(0);
  assert.equal(rate.rate, START_VIDEO_BIT_RATE);

  rate.lower(600.4, 1000);
  assert.equal(rate.rate, 600);
  assert.equal(rate.raise(1000 + RAISE_AFTER_MS - 1), false);
  assert.equal(rate.raise(1000 + RAISE_AFTER_MS), true);
  assert.equal(rate.rate, 660);

  rate.lower(10, 0);
  assert.equal(rate.rate, MIN_VIDEO_BIT_RATE);

  let now = 0;
  while (rate.raise((now += RAISE_AFTER_MS))) {
    assert.ok(rate.rate <= MAX_VIDEO_BIT_RATE);
  }
  assert.equal(rate.rate, MAX_VIDEO_BIT_RATE);
});

// Only the caller gets a call state, so we have to look at the call itself.
for (const through of ["the friend", "the home"]) {
  test(`we see the video of a caller when we answer ${through}`, async () => {
    const friend = { number: 0, publicKey: new Uint8Array(32) } as unknown as Friend;
    const ring: ToxAVEvent = { type: "CALL", friend, audioEnabled: true, videoEnabled: true };
    const events = mock.method(ToxAV.prototype, "events", async function* () {
      yield ring;
    });
    const answer = mock.method(ToxAV.prototype, "answer", () => {});
    const media = new Proxy({}, { get: () => () => true }) as CallMedia;
    using tox = new Tox({ udpEnabled: false });
    using calls = new AVCalls(
      tox,
      media,
      () => friend,
      () => true,
      () => {}
    );
    try {
      if (through === "the home") {
        await calls.expect("00".repeat(32), true, false);
      } else {
        await new Promise(setImmediate);
        await calls.answer(friend, false);
      }
      await new Promise(setImmediate);
      assert.equal(calls.call?.phase, "active");
      assert.equal(calls.call?.theirVideo, true);
    } finally {
      events.mock.restore();
      answer.mock.restore();
    }
  });
}
