import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { BootstrapError, Tox } from "js-toxcore-c";

import { BOOTSTRAP_EVERY_MS, Bootstrapper, bootstrap } from "../src/node.ts";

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

const nodeAt = (host: string) => ({
  host,
  port: 33445,
  tcpPorts: [3389],
  publicKey: "01".repeat(32),
});

test("a node whose host has no address doesn't stop the others", () => {
  using tox = new Tox({ udpEnabled: false });
  const bootstraps = mock.method(tox, "bootstrap");
  bootstrap(tox, [nodeAt("no host"), nodeAt("127.0.0.1")]);
  assert.equal(bootstraps.mock.callCount(), 1);
});

test("Tox gets the relays of a node that it can't reach", () => {
  using tox = new Tox({ udpEnabled: false });
  mock.method(tox, "bootstrap", () => {
    throw new BootstrapError("BAD_HOST");
  });
  const relays = mock.method(tox, "addTcpRelay");
  bootstrap(tox, [nodeAt("127.0.0.1")]);
  assert.equal(relays.mock.callCount(), 1);
});
