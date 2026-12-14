import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { BOOTSTRAP_EVERY_MS, Bootstrapper } from "../src/node.ts";

test("a Tox bootstraps again while it's offline", () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    let bootstraps = 0;
    using bootstrapper = new Bootstrapper(() => bootstraps++);
    assert.equal(bootstraps, 1);
    mock.timers.tick(BOOTSTRAP_EVERY_MS * 2);
    assert.equal(bootstraps, 3);

    bootstrapper.connection("TCP");
    mock.timers.tick(BOOTSTRAP_EVERY_MS * 2);
    assert.equal(bootstraps, 3);

    bootstrapper.connection("NONE");
    mock.timers.tick(BOOTSTRAP_EVERY_MS);
    assert.equal(bootstraps, 4);
  } finally {
    mock.timers.reset();
  }
});
