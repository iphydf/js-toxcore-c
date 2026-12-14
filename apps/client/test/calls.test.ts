import assert from "node:assert/strict";
import { test } from "node:test";

import {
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
