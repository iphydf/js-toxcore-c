import { Media, type VideoFrame } from "app-media";
import { ImageFactory, type Image } from "nitro-ui-renderer/hybrids";

import { Observable, type CallMedia, type Frame } from "./model.ts";

/** The videos of the call on screen. */
export interface Videos {
  readonly theirs: Image | null;
  readonly ours: Image | null;
}

const native = new Media();

export const videos = new Observable<Videos>({ theirs: null, ours: null });

/** Drop frames while the previous frame is still converting. */
const converting = { theirs: false, ours: false };

/** Each stream's number of stops. A frame converted before a stop is no longer shown. */
const stops = { theirs: 0, ours: 0 };

function toNative(frame: Frame): VideoFrame {
  return {
    width: frame.width,
    height: frame.height,
    y: frame.y.slice().buffer as ArrayBuffer,
    u: frame.u.slice().buffer as ArrayBuffer,
    v: frame.v.slice().buffer as ArrayBuffer,
  };
}

function showFrame(which: keyof Videos, frame: VideoFrame | null): void {
  if (frame === null) {
    stops[which]++;
    videos.set({ ...videos.snapshot(), [which]: null });
    return;
  }
  if (converting[which]) {
    return;
  }
  converting[which] = true;
  const stop = stops[which];
  // A conversion that throws must still end in `finally`.
  void Promise.resolve()
    .then(() => native.toRgba(frame))
    .then((buffer) =>
      ImageFactory.loadFromRawPixelDataAsync({
        buffer,
        width: frame.width,
        height: frame.height,
        pixelFormat: "RGBA",
      })
    )
    .then((image) => {
      if (stops[which] === stop) {
        videos.set({ ...videos.snapshot(), [which]: image });
      }
    })
    .finally(() => {
      converting[which] = false;
    });
}

/** Get the current and available call audio outputs. */
export function outputs(): { current: string; all: readonly string[] } {
  return { current: native.output, all: native.outputs };
}

export function setOutput(output: string): void {
  native.output = output;
}

/** Get the call media of the phone. */
export function callMedia(inCall: (on: boolean, video: boolean) => void): CallMedia {
  return {
    permit: (video) => native.requestPermissions(video),
    startAudio: (audio) => {
      native.onAudio = (pcm) => audio(new Int16Array(pcm));
      native.startAudio();
    },
    stopAudio: () => {
      native.stopAudio();
      native.onAudio = undefined;
    },
    setMicrophone: (on) => native.setMicrophone(on),
    play: (pcm, channels, rate) => native.play(pcm.slice().buffer as ArrayBuffer, channels, rate),
    startCamera: (front, video) => {
      native.onVideo = (raw) => {
        const frame = {
          width: raw.width,
          height: raw.height,
          y: new Uint8Array(raw.y),
          u: new Uint8Array(raw.u),
          v: new Uint8Array(raw.v),
        };
        video(frame);
        showFrame("ours", toNative(frame));
      };
      return native.startCamera(front);
    },
    stopCamera: () => {
      native.stopCamera();
      native.onVideo = undefined;
      showFrame("ours", null);
    },
    show: (frame) => showFrame("theirs", frame === null ? null : toNative(frame)),
    inCall,
  };
}
