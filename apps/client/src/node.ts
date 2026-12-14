import type { Connection, Tox } from "js-toxcore-c";

import { fromHex } from "./hex.ts";

/** A bootstrap node. We also use it as a TCP relay on each of `tcpPorts`. */
export interface Node {
  host: string;
  port: number;
  tcpPorts: readonly number[];
  publicKey: string;
}

/** The time between bootstraps while a Tox is offline. */
export const BOOTSTRAP_EVERY_MS = 30_000;

/**
 * Bootstrap a Tox, and again while it's offline. Toxcore gives up on TCP
 * relays it can't reach, so a Tox that started without a network would never
 * connect over TCP.
 */
export class Bootstrapper implements Disposable {
  readonly #bootstrap: () => void;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(bootstrap: () => void) {
    this.#bootstrap = bootstrap;
    bootstrap();
    this.connection("NONE");
  }

  /** Call with each connection status the Tox reports. */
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

/** Bootstrap from the nodes, and add them as TCP relays. */
export function bootstrap(tox: Tox, nodes: readonly Node[]): void {
  for (const node of nodes) {
    const key = fromHex(node.publicKey);
    tox.bootstrap(node.host, node.port, key);
    for (const port of node.tcpPorts) {
      tox.addTcpRelay(node.host, port, key);
    }
  }
}
