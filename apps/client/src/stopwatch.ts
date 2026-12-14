/** Simple timer for logging elapsed startup step durations. */
export class Stopwatch {
  readonly #name: string;
  readonly #log: (message: string) => void;
  readonly #start = Date.now();
  #last = this.#start;
  readonly #done = new Set<string>();

  constructor(name: string, log: (message: string) => void) {
    this.#name = name;
    this.#log = log;
  }

  /**
   * Log the elapsed time since the previous step and since creation. We only
   * log each step once.
   */
  step(what: string): void {
    if (this.#done.has(what)) {
      return;
    }
    this.#done.add(what);
    const now = Date.now();
    const since = now - this.#last;
    this.#log(`${this.#name}: ${what} after ${since} ms, ${now - this.#start} ms in all`);
    this.#last = now;
  }
}
