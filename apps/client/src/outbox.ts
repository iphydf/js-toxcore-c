import { FriendCustomPacketError, type Friend } from "js-toxcore-c";

/** Delay (in ms) before we retry flushing after a `SENDQ` error. */
const RETRY_MS = 50;

/**
 * Ordered queue for outgoing custom lossless packets to a friend. If the
 * send queue fills up, we keep the remaining packets and retry after
 * `RETRY_MS`.
 */
export class Outbox {
  #friend: Friend | undefined;
  #packets: Uint8Array[] = [];
  #retrying = false;

  /** Queue packets for `friend` and flush them. */
  send(friend: Friend, packets: readonly Uint8Array[]): void {
    this.#friend = friend;
    this.#packets.push(...packets);
    this.#flush();
  }

  /**
   * Drop all queued packets when the friend disconnects. We can't send them
   * until a new session starts.
   */
  clear(): void {
    this.#packets = [];
    this.#friend = undefined;
  }

  #flush(): void {
    const friend = this.#friend;
    while (friend !== undefined && this.#packets.length > 0) {
      try {
        friend.sendLosslessPacket(this.#packets[0]!);
      } catch (e) {
        if (!(e instanceof FriendCustomPacketError)) {
          throw e;
        }
        if (e.code === "SENDQ") {
          this.#retry();
        } else {
          // The friend is offline; clear the queue because a fresh sync session
          // will start on reconnect.
          this.clear();
        }
        return;
      }
      this.#packets.shift();
    }
  }

  #retry(): void {
    if (this.#retrying) {
      return;
    }
    this.#retrying = true;
    setTimeout(() => {
      this.#retrying = false;
      this.#flush();
    }, RETRY_MS);
  }
}
