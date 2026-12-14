import { FriendCustomPacketError, type Friend } from "js-toxcore-c";

/** The time before we try again when toxcore's send queue is full. */
const RETRY_MS = 50;

/**
 * Lossless packets for a friend, sent in order. When toxcore's send queue is
 * full, the rest wait and go a little later.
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

  /** Drop waiting packets when the friend goes offline. */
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
          // The friend is gone. A new session starts when it comes back.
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
