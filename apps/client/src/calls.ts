import type { Friend, Tox } from "js-toxcore-c";
import {
  AvAnswerError,
  AvBitRateSetError,
  AvCallControlError,
  AvCallError,
  AvSendFrameError,
  ToxAV,
  type ToxAVEvent,
} from "js-toxcore-c/toxav";

import { Observable } from "./model.ts";
import type { CallNote } from "./store.ts";

/** A planar YUV 4:2:0 frame with no padding between rows. */
export interface Frame {
  readonly width: number;
  readonly height: number;
  readonly y: Uint8Array;
  readonly u: Uint8Array;
  readonly v: Uint8Array;
}

/** Media capture devices and video output view. */
export interface CallMedia {
  /**
   * Request microphone permission (and camera permission if `video` is true).
   * This returns false if we do not have a microphone.
   */
  permit(video: boolean): Promise<boolean>;
  /** Enable audio capture and playback. `audio` receives 20 ms chunks of 48 kHz mono PCM. */
  startAudio(audio: (pcm: Int16Array) => void): void;
  stopAudio(): void;
  setMicrophone(on: boolean): void;
  play(pcm: Int16Array, channels: number, rate: number): void;
  /**
   * Open the requested camera and stream local video frames. Return false if
   * no camera is available.
   */
  startCamera(front: boolean, video: (frame: Frame) => void): boolean;
  stopCamera(): void;
  /** Render a remote video frame or pass null to hide. */
  show(frame: Frame | null): void;
  /** Keep the microphone active during a call (and the camera for video calls). */
  inCall(on: boolean, video: boolean): void;
}

export type CallPhase =
  /** Incoming call waiting to be answered. */
  | "ringing"
  /** Outgoing call waiting for an answer. */
  | "calling"
  /** The home is connecting an answered call for a linked profile. */
  | "connecting"
  | "active"
  /** Active call handled by another device on this account. */
  | "elsewhere";

/** Current call state for the UI. This is immutable; every update creates a new object. */
export interface CallState {
  /** Friend public key in hex. */
  readonly key: string;
  readonly incoming: boolean;
  readonly video: boolean;
  readonly phase: CallPhase;
  /** Timestamp when the call became active (ms since epoch, 0 before active). */
  readonly since: number;
  readonly microphone: boolean;
  readonly camera: boolean;
  readonly front: boolean;
  /** True if the remote peer is currently sending video. */
  readonly theirVideo: boolean;
}

/** Default and bounded call bit rates (in kbit/s). These are passed to ToxAV. */
export const AUDIO_BIT_RATE = 48;
export const START_VIDEO_BIT_RATE = 1000;
export const MIN_VIDEO_BIT_RATE = 150;
export const MAX_VIDEO_BIT_RATE = 1500;

/** Wait time (in ms) without a bit-rate reduction before we raise the video bit rate by 10%. */
export const RAISE_AFTER_MS = 5000;

/**
 * Controller for the outgoing video bit rate. It drops immediately when ToxAV
 * suggests a lower rate, then gradually ramps back up if no further
 * reductions arrive.
 */
export class VideoBitRate {
  #rate = START_VIDEO_BIT_RATE;
  #since: number;

  constructor(now: number) {
    this.#since = now;
  }

  get rate(): number {
    return this.#rate;
  }

  /** Apply a lower bit rate suggested by ToxAV (clamped to our allowed range). */
  lower(suggested: number, now: number): void {
    const rate = Math.round(suggested);
    this.#set(Math.min(Math.max(rate, MIN_VIDEO_BIT_RATE), MAX_VIDEO_BIT_RATE), now);
  }

  /**
   * Raise the bit rate by 10% if `RAISE_AFTER_MS` has elapsed since the last
   * change. It returns whether the rate changed.
   */
  raise(now: number): boolean {
    if (this.#rate >= MAX_VIDEO_BIT_RATE || now - this.#since < RAISE_AFTER_MS) {
      return false;
    }
    this.#set(Math.min(Math.floor((this.#rate * 11) / 10), MAX_VIDEO_BIT_RATE), now);
    return true;
  }

  #set(rate: number, now: number): void {
    this.#rate = rate;
    this.#since = now;
  }
}

/** Microphone audio sampling rate (48 kHz mono). */
const RATE = 48000;

/** State for a call relayed by a home between a friend and a linked device. */
interface Relay {
  readonly friend: Friend;
  readonly device: Friend;
  readonly video: boolean;
  /** True if this call was initiated by the friend. */
  readonly incoming: boolean;
  /** Timestamp when the friend joined the call (ms since epoch, or 0 if not yet connected). */
  since: number;
}

/** Get the call log summary for a finished call. */
export function outcome(call: CallState, now: number): CallNote {
  if (call.phase === "active") {
    return {
      video: call.video,
      outcome: "answered",
      seconds: Math.round((now - call.since) / 1000),
    };
  }
  return {
    video: call.video,
    outcome: call.incoming && call.phase === "ringing" ? "declined" : "missed",
    seconds: 0,
  };
}

/**
 * Single-call ToxAV session manager. This sends media to `peer` (the friend
 * directly for a local profile, or the home for a linked profile).
 */
export class AVCalls {
  readonly state = new Observable<CallState | null>(null);
  readonly #av: ToxAV;
  readonly #media: CallMedia;
  readonly #friend: (key: string) => Friend | undefined;
  /** Report the final outcome when a call ends. */
  readonly #ended: (key: string, incoming: boolean, note: CallNote) => void;
  /** Invoked when a friend calls. If this returns false, we reject the call. */
  readonly #ringing: (key: string, video: boolean) => boolean;
  #peer: Friend | undefined;
  #videoBitRate = new VideoBitRate(0);
  /** On a home, a relayed call between a friend and a linked device. */
  #relay: Relay | null = null;
  #disposed = false;

  constructor(
    tox: Tox,
    media: CallMedia,
    friend: (key: string) => Friend | undefined,
    ringing: (key: string, video: boolean) => boolean,
    ended: (key: string, incoming: boolean, note: CallNote) => void
  ) {
    this.#av = new ToxAV(tox);
    this.#media = media;
    this.#friend = friend;
    this.#ringing = ringing;
    this.#ended = ended;
    void this.#run();
  }

  get call(): CallState | null {
    return this.state.snapshot();
  }

  /** Place an outgoing call to `key` via `peer`. */
  async place(key: string, peer: Friend, video: boolean): Promise<void> {
    if (this.call !== null || !(await this.#media.permit(video))) {
      return;
    }
    try {
      this.#av.call(peer, AUDIO_BIT_RATE, video ? START_VIDEO_BIT_RATE : 0);
    } catch (e) {
      // We can't start the call if the peer is offline or busy.
      if (e instanceof AvCallError) {
        return;
      }
      throw e;
    }
    this.#peer = peer;
    this.#set(this.#fresh(key, false, video, "calling"));
    this.#media.inCall(true, video);
  }

  /** Answer the currently ringing call via `peer`. */
  async answer(peer: Friend, video: boolean): Promise<boolean> {
    const call = this.call;
    if (call === null || !(await this.#media.permit(video))) {
      return false;
    }
    try {
      this.#av.answer(peer, AUDIO_BIT_RATE, video ? START_VIDEO_BIT_RATE : 0);
    } catch (e) {
      // Ignore answer errors; the caller probably hung up before we could answer.
      if (e instanceof AvAnswerError) {
        return false;
      }
      throw e;
    }
    this.#peer = peer;
    this.#activate({ ...call, video, camera: video });
    return true;
  }

  /**
   * Prepare for the home to relay a call with `key`. This puts the UI into the
   * "connecting" phase (or "calling" if we initiated it) until ToxAV connects.
   */
  async expect(key: string, incoming: boolean, video: boolean): Promise<boolean> {
    if (!(await this.#media.permit(video))) {
      return false;
    }
    const phase = incoming ? "connecting" : "calling";
    this.#set({
      ...(this.call ?? this.#fresh(key, incoming, video, phase)),
      phase,
      video,
      camera: video,
    });
    this.#media.inCall(true, video);
    return true;
  }

  /**
   * Display a call that is ringing or active on another device (we have no
   * local ToxAV session for it).
   */
  show(call: CallState | null): void {
    if (this.#peer === undefined) {
      this.#set(call);
    }
  }

  hangUp(): void {
    const call = this.call;
    if (call === null) {
      return;
    }
    const peer = this.#peer ?? this.#friend(call.key);
    if (peer !== undefined) {
      this.#control(peer, "CANCEL");
    }
    this.#end();
  }

  setMicrophone(on: boolean): void {
    const call = this.call;
    if (call !== null) {
      this.#media.setMicrophone(on);
      this.#set({ ...call, microphone: on });
    }
  }

  async setCamera(on: boolean): Promise<void> {
    // Audio-only calls do not request camera permission upfront.
    if (on && !(await this.#media.permit(true))) {
      return;
    }
    const call = this.call;
    if (call === null || this.#peer === undefined) {
      return;
    }
    if (on) {
      this.#setVideoBitRate(this.#peer);
      if (!this.#startCamera(call.front)) {
        return;
      }
    } else {
      this.#media.stopCamera();
    }
    this.#control(this.#peer, on ? "SHOW_VIDEO" : "HIDE_VIDEO");
    this.#media.inCall(true, on);
    this.#set({ ...call, camera: on });
  }

  switchCamera(): void {
    const call = this.call;
    if (call?.camera === true && this.#startCamera(!call.front)) {
      this.#set({ ...call, front: !call.front });
    }
  }

  [Symbol.dispose](): void {
    if (this.call !== null) {
      this.#end();
    }
    this.#disposed = true;
  }

  async #run(): Promise<void> {
    for await (const event of this.#av.events()) {
      if (this.#disposed) {
        return;
      }
      this.#handle(event);
    }
  }

  #handle(event: ToxAVEvent): void {
    if (this.#relay !== null) {
      this.#relayed(this.#relay, event);
      return;
    }
    const call = this.call;
    switch (event.type) {
      case "CALL": {
        if (call !== null && this.#peer === undefined && call.phase !== "ringing") {
          this.#set({ ...call, theirVideo: event.videoEnabled });
          void this.answer(event.friend, call.video);
          return;
        }
        const key = toKey(event.friend);
        if (call !== null || !this.#ringing(key, event.videoEnabled)) {
          this.#control(event.friend, "CANCEL");
          if (call === null || call.key !== key) {
            this.#ended(key, true, { video: event.videoEnabled, outcome: "missed", seconds: 0 });
          }
          return;
        }
        this.#peer = event.friend;
        this.#set(this.#fresh(key, true, event.videoEnabled, "ringing"));
        this.#media.inCall(true, false);
        break;
      }
      case "CALL_STATE": {
        if (call === null || event.friend.number !== this.#peer?.number) {
          return;
        }
        if (event.state.has("FINISHED") || event.state.has("ERROR")) {
          this.#end();
          return;
        }
        const theirVideo = event.state.has("SENDING_V");
        if (call.phase === "calling") {
          this.#activate({ ...call, theirVideo });
        } else {
          this.#set({ ...call, theirVideo });
        }
        if (!theirVideo) {
          this.#media.show(null);
        }
        break;
      }
      case "AUDIO_RECEIVE_FRAME":
        if (call?.phase === "active") {
          this.#media.play(event.pcm, event.channels, event.samplingRate);
        }
        break;
      case "VIDEO_RECEIVE_FRAME":
        if (call?.phase === "active") {
          this.#media.show(event);
        }
        break;
      case "VIDEO_BIT_RATE":
        if (call?.camera === true && event.friend.number === this.#peer?.number) {
          this.#videoBitRate.lower(event.videoBitRate, Date.now());
          this.#setVideoBitRate(event.friend);
        }
        break;
      case "AUDIO_BIT_RATE":
        break;
    }
  }

  #fresh(key: string, incoming: boolean, video: boolean, phase: CallPhase): CallState {
    return {
      key,
      incoming,
      video,
      phase,
      since: 0,
      microphone: true,
      camera: video,
      front: true,
      // We only get a call state when they change something.
      theirVideo: incoming && video,
    };
  }

  #activate(call: CallState): void {
    const now = Date.now();
    this.#videoBitRate = new VideoBitRate(now);
    this.#set({ ...call, phase: "active", since: now });
    this.#media.startAudio((pcm) => {
      const peer = this.#peer;
      if (peer !== undefined && this.call?.phase === "active") {
        this.#send(() => this.#av.audioSendFrame(peer, pcm, 1, RATE));
      }
    });
    this.#media.setMicrophone(call.microphone);
    if (call.camera) {
      this.#startCamera(call.front);
    }
    this.#media.inCall(true, call.camera);
  }

  #startCamera(front: boolean): boolean {
    return this.#media.startCamera(front, (frame) => {
      const peer = this.#peer;
      if (peer !== undefined && this.call?.phase === "active" && this.call.camera) {
        if (this.#videoBitRate.raise(Date.now())) {
          this.#setVideoBitRate(peer);
        }
        this.#send(() =>
          this.#av.videoSendFrame(peer, frame.width, frame.height, frame.y, frame.u, frame.v)
        );
      }
    });
  }

  /**
   * Relay a call between a friend and a linked device. If the friend is already
   * ringing, we answer immediately; otherwise we place an outgoing call and
   * dial the device once the friend answers.
   */
  relay(friend: Friend, device: Friend, video: boolean): void {
    const call = this.call;
    const key = toKey(friend);
    const rate = video ? START_VIDEO_BIT_RATE : 0;
    try {
      if (call?.phase === "ringing" && call.incoming && call.key === key) {
        this.#av.answer(friend, AUDIO_BIT_RATE, rate);
      } else if (call === null) {
        this.#av.call(friend, AUDIO_BIT_RATE, rate);
      } else {
        return;
      }
    } catch (e) {
      // The friend may have hung up or disconnected in the meantime.
      if (e instanceof AvAnswerError || e instanceof AvCallError) {
        return;
      }
      throw e;
    }
    const incoming = call !== null;
    this.#peer = undefined;
    this.#relay = { friend, device, video, incoming, since: incoming ? Date.now() : 0 };
    this.#set({ ...this.#fresh(key, incoming, video, "elsewhere"), since: Date.now() });
    this.#media.inCall(false, false);
    if (incoming) {
      this.#callDevice();
    }
  }

  /** Hang up a relayed call with `friendKey`. If it is still ringing, we decline it. */
  relayHangUp(friendKey: string): void {
    const relay = this.#relay;
    if (relay !== null && toKey(relay.friend) === friendKey) {
      this.#control(relay.friend, "CANCEL");
      this.#endRelay(relay);
    } else if (this.call?.key === friendKey) {
      this.hangUp();
    }
  }

  #callDevice(): void {
    const relay = this.#relay!;
    try {
      this.#av.call(relay.device, AUDIO_BIT_RATE, relay.video ? START_VIDEO_BIT_RATE : 0);
    } catch (e) {
      // The linked device is offline; we cancel the friend side too.
      if (!(e instanceof AvCallError)) {
        throw e;
      }
      this.#control(relay.friend, "CANCEL");
      this.#endRelay(relay);
    }
  }

  /**
   * Relay audio and video frames between the friend and device. If either side
   * disconnects, we cancel both calls.
   */
  #relayed(relay: Relay, event: ToxAVEvent): void {
    const fromFriend = event.friend.number === relay.friend.number;
    const fromDevice = event.friend.number === relay.device.number;
    const other = fromFriend ? relay.device : relay.friend;
    switch (event.type) {
      case "CALL":
        // Reject incoming calls because we are currently relaying another call.
        this.#control(event.friend, "CANCEL");
        this.#ended(toKey(event.friend), true, {
          video: event.videoEnabled,
          outcome: "missed",
          seconds: 0,
        });
        break;
      case "CALL_STATE":
        if (event.state.has("FINISHED") || event.state.has("ERROR")) {
          if (fromFriend || fromDevice) {
            this.#control(other, "CANCEL");
            this.#endRelay(relay);
          }
        } else if (fromFriend && relay.since === 0) {
          // The friend answered.
          relay.since = Date.now();
          this.#callDevice();
        }
        break;
      case "AUDIO_RECEIVE_FRAME":
        if (fromFriend || fromDevice) {
          this.#send(() =>
            this.#av.audioSendFrame(other, event.pcm, event.channels, event.samplingRate)
          );
        }
        break;
      case "VIDEO_RECEIVE_FRAME":
        if (fromFriend || fromDevice) {
          this.#send(() =>
            this.#av.videoSendFrame(other, event.width, event.height, event.y, event.u, event.v)
          );
        }
        break;
      case "AUDIO_BIT_RATE":
      case "VIDEO_BIT_RATE":
        break;
    }
  }

  #endRelay(relay: Relay): void {
    this.#relay = null;
    this.#set(null);
    const answered = relay.since !== 0;
    this.#ended(toKey(relay.friend), relay.incoming, {
      video: relay.video,
      outcome: answered ? "answered" : "missed",
      seconds: answered ? Math.round((Date.now() - relay.since) / 1000) : 0,
    });
  }

  #end(): void {
    const call = this.call;
    this.#media.stopCamera();
    this.#media.stopAudio();
    this.#media.show(null);
    this.#media.inCall(false, false);
    this.#peer = undefined;
    this.#set(null);
    if (call !== null && call.phase !== "elsewhere") {
      this.#ended(call.key, call.incoming, outcome(call, Date.now()));
    }
  }

  #setVideoBitRate(peer: Friend): void {
    try {
      this.#av.videoSetBitRate(peer, this.#videoBitRate.rate);
    } catch (e) {
      // Ignore this if the call has ended.
      if (!(e instanceof AvBitRateSetError)) {
        throw e;
      }
    }
  }

  #send(send: () => void): void {
    try {
      send();
    } catch (e) {
      // Late frames can arrive right as the call tears down; just drop them.
      if (!(e instanceof AvSendFrameError)) {
        throw e;
      }
    }
  }

  #control(peer: Friend, control: "CANCEL" | "SHOW_VIDEO" | "HIDE_VIDEO"): void {
    try {
      this.#av.callControl(peer, control);
    } catch (e) {
      if (!(e instanceof AvCallControlError)) {
        throw e;
      }
    }
  }

  #set(call: CallState | null): void {
    this.state.set(call);
  }
}

function toKey(friend: Friend): string {
  return Array.from(friend.publicKey, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}
