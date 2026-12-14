import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/Media";

/** Tightly packed planar YUV 4:2:0 (I420) video frame with no row padding. */
export interface VideoFrame {
  width: number;
  height: number;
  y: ArrayBuffer;
  /** Chroma plane of size `((width + 1) / 2) * ((height + 1) / 2)` bytes (same size as `v`). */
  u: ArrayBuffer;
  v: ArrayBuffer;
}

/** Native bridge for call audio (microphone/speaker) and camera video. */
@Android({ language: "kotlin", implementation: { className: "HybridMedia" } })
export declare class Media extends HybridObject {
  public constructor();
  /**
   * This callback receives 20 ms frames of 48 kHz mono 16-bit PCM audio from the
   * microphone. If the JS thread falls behind, we drop new frames.
   */
  onAudio?: (pcm: ArrayBuffer) => void;
  /**
   * This callback receives upright I420 camera frames (at most 15 fps). If a
   * previous frame is still being processed, we drop new frames.
   */
  onVideo?: (frame: VideoFrame) => void;
  /** Request microphone permission (and camera permission if `video` is true). It returns false if we do not have microphone access. */
  requestPermissions(video: boolean): Promise<boolean>;
  /** Start audio capture and playback for a call. */
  startAudio(): void;
  stopAudio(): void;
  /** Mute or unmute the microphone. */
  setMicrophone(on: boolean): void;
  /** Queue interleaved 16-bit PCM samples for speaker playback. */
  play(pcm: ArrayBuffer, channels: number, rate: number): void;
  /** Start the front or back camera. It returns false if no camera is available or we do not have permission. */
  startCamera(front: boolean): boolean;
  stopCamera(): void;
  /** List of all available call audio outputs ("earpiece", "speaker", "wired", or "bluetooth"). */
  readonly outputs: string[];
  output: string;
  /** Convert an I420 frame to RGBA pixels on a worker thread for rendering. */
  toRgba(frame: VideoFrame): Promise<ArrayBuffer>;
}
