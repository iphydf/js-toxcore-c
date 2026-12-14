import type { HeldAccount, PairingLink } from "js-toxcore-c/sync";

import { Observable, sameHeld, type Holdings, type Platform, type Session } from "./session.ts";
import { Store, type Storage } from "./store.ts";

/** Default profile ID from before multi-profile support. */
const FIRST = "js-tox";

/** The profiles and which one is on screen. Every change makes a new object. */
export interface ProfilesState {
  /** List of profile IDs in creation order. */
  readonly ids: readonly string[];
  readonly active: string;
}

/** The storage and platform that profiles run on. */
export interface Device {
  /** Open the storage of a profile, or of the list of profiles. */
  storage(id: string): Storage;
  /** Start a session for a profile store. */
  start(store: Store, platform: Platform): Session;
  readonly platform: Omit<Platform, "holdings">;
}

/** Accounts by profile. Each profile tells its devices about all of them. */
export class HeldAccounts {
  readonly #byProfile = new Map<string, HeldAccount>();
  readonly #listeners = new Set<() => void>();

  /** Get the holdings as profile `id` sees them. */
  of(id: string): Holdings {
    return {
      list: () => [...this.#byProfile.values()],
      hold: (account) => {
        const old = this.#byProfile.get(id);
        if (old === undefined || !sameHeld(old, account)) {
          this.#byProfile.set(id, account);
          this.#changed();
        }
      },
      subscribe: (listener) => {
        this.#listeners.add(listener);
        return () => {
          this.#listeners.delete(listener);
        };
      },
    };
  }

  remove(id: string): void {
    if (this.#byProfile.delete(id)) {
      this.#changed();
    }
  }

  #changed(): void {
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}

/**
 * All profiles on the device. They all run at once, and each has its own
 * storage. Notification tags start with the profile ID and a slash.
 */
export class Profiles {
  readonly #device: Device;
  readonly #list: Storage;
  readonly #sessions = new Map<string, Session>();
  readonly #held = new HeldAccounts();
  /** The profiles that want to stay connected while the app is closed. */
  readonly #staying = new Set<string>();
  readonly #state: Observable<ProfilesState>;

  constructor(device: Device) {
    this.#device = device;
    this.#list = device.storage(`${FIRST}.profiles`);
    const json = this.#list.getString("ids");
    const ids = json === undefined ? [FIRST] : (JSON.parse(json) as string[]);
    for (const id of ids) {
      this.#run(id);
    }
    const active = this.#list.getString("active");
    this.#state = new Observable({
      ids,
      active: active !== undefined && ids.includes(active) ? active : FIRST,
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => this.#state.subscribe(listener);

  readonly snapshot = (): ProfilesState => this.#state.snapshot();

  session(id: string): Session {
    const session = this.#sessions.get(id);
    if (session === undefined) {
      throw new Error(`no profile ${id}`);
    }
    return session;
  }

  /** Show a profile. */
  activate(id: string): void {
    if (this.#sessions.has(id)) {
      this.#list.set("active", id);
      this.#state.set({ ...this.snapshot(), active: id });
    }
  }

  /** Make a profile linked to the account of a pairing link, and show it. */
  link(link: PairingLink): void {
    this.#add((store) =>
      store.saveLink({ home: link.address, code: link.code, since: Date.now() })
    );
  }

  /** Make a profile on this device, new or from Tox savedata, and show it. */
  create(savedata?: Uint8Array): void {
    this.#add((store) => {
      if (savedata !== undefined) {
        store.saveProfile(savedata);
      }
    });
  }

  /** Delete a profile and its chats from this device. The last profile stays. */
  remove(id: string): void {
    const ids = this.snapshot().ids.filter((i) => i !== id);
    const session = this.#sessions.get(id);
    if (ids.length === 0 || session === undefined) {
      return;
    }
    session[Symbol.dispose]();
    this.#sessions.delete(id);
    this.#held.remove(id);
    this.#staying.delete(id);
    this.#device.platform.setStayConnected(this.#staying.size > 0);
    const storage = this.#device.storage(id);
    for (const key of storage.getAllKeys()) {
      storage.remove(key);
    }
    this.#list.set("ids", JSON.stringify(ids));
    const active = this.snapshot().active === id ? ids[0]! : this.snapshot().active;
    this.#list.set("active", active);
    this.#state.set({ ids, active });
  }

  #add(setUp: (store: Store) => void): void {
    const id = `${FIRST}.${Date.now().toString(36)}`;
    setUp(new Store(this.#device.storage(id)));
    const ids = [...this.snapshot().ids, id];
    this.#list.set("ids", JSON.stringify(ids));
    this.#run(id);
    this.#state.set({ ...this.snapshot(), ids });
    this.activate(id);
  }

  /** Call when the app comes on screen. */
  onScreen(): void {
    for (const session of this.#sessions.values()) {
      session.onScreen();
    }
  }

  #run(id: string): void {
    const platform = this.#device.platform;
    this.#sessions.set(
      id,
      this.#device.start(new Store(this.#device.storage(id)), {
        get visible() {
          return platform.visible;
        },
        deviceName: platform.deviceName,
        osName: platform.osName,
        holdings: this.#held.of(id),
        files: platform.files,
        dir: `${platform.dir}/${id}`,
        log: (message) => platform.log(`${id}: ${message}`),
        random: (length) => platform.random(length),
        setStayConnected: (stay) => {
          if (stay) {
            this.#staying.add(id);
          } else {
            this.#staying.delete(id);
          }
          platform.setStayConnected(this.#staying.size > 0);
        },
        media: platform.media,
        ring: (tag, title, video) => platform.ring(`${id}/${tag}`, title, video),
        notify: (tag, title, text) => platform.notify(`${id}/${tag}`, title, text),
        cancel: (tag) => platform.cancel(`${id}/${tag}`),
      })
    );
  }
}
