import { BootstrapError, type Connection, type Tox } from "js-toxcore-c";

import { fromHex } from "./hex.ts";

/** A bootstrap node. We also use it as a TCP relay on each of `tcpPorts`. */
export interface Node {
  host: string;
  port: number;
  tcpPorts: readonly number[];
  publicKey: string;
}

/** Retry interval (in ms) for re-bootstrapping while disconnected. */
export const BOOTSTRAP_EVERY_MS = 30_000;

/**
 * Periodically re-bootstrap a Tox instance while it is offline. This is
 * needed because toxcore drops unreachable TCP relays, meaning an instance
 * that starts without network connectivity would otherwise never reconnect
 * over TCP.
 */
export class Bootstrapper implements Disposable {
  readonly #bootstrap: () => void;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(bootstrap: () => void) {
    this.#bootstrap = bootstrap;
    bootstrap();
    this.connection("NONE");
  }

  /** Notify the bootstrapper whenever the Tox connection status changes. */
  connection(status: Connection): void {
    if (status !== "NONE") {
      clearInterval(this.#timer);
      this.#timer = undefined;
    } else if (this.#timer === undefined) {
      this.#timer = setInterval(this.#bootstrap, BOOTSTRAP_EVERY_MS);
    }
  }

  [Symbol.dispose](): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
}

/**
 * Bootstrap `tox` against the given nodes and register their TCP relay ports.
 * Nodes without an address are skipped. Without a network, that's all nodes
 * with a host name.
 */
export function bootstrap(tox: Tox, nodes: readonly Node[]): void {
  for (const node of nodes) {
    const key = fromHex(node.publicKey);
    try {
      // Add the relays first, because bootstrapping fails without a network.
      for (const port of node.tcpPorts) {
        tox.addTcpRelay(node.host, port, key);
      }
      tox.bootstrap(node.host, node.port, key);
    } catch (error) {
      if (!(error instanceof BootstrapError)) throw error;
    }
  }
}
