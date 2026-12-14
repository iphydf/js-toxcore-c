import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/Background";

/** Native bridge for the Android foreground service and notifications. */
@Android({ language: "kotlin", implementation: { className: "HybridBackground" } })
export declare class Background extends HybridObject {
  public constructor();
  /** If true, a foreground service will keep the app running in the background. */
  stayConnected: boolean;
  /** This is true while the app is visible in the foreground. */
  readonly visible: boolean;
  /** Device name from system settings. This falls back to the hardware model if no name is set. */
  readonly deviceName: string;
  /** Operating system name and version (e.g. "Android 16"). */
  readonly osName: string;
  /** Called when the app moves between foreground and background. */
  onVisibleChanged?: (visible: boolean) => void;
  /** This callback receives the notification tag when the user taps a message notification. */
  onOpen?: (tag: string) => void;
  /** Show a notification that opens the app when tapped. Using the same tag will replace an existing one. */
  notify(tag: string, title: string, text: string): void;
  cancel(tag: string): void;
  /** This callback is called when the user answers or declines a call from a notification. */
  onCall?: (tag: string, answer: boolean) => void;
  /** Show an incoming call notification over the lock screen. Reusing a tag replaces it; call cancel() to stop ringing. */
  ring(tag: string, title: string, video: boolean): void;
  /** Update the foreground service for a call (microphone access, plus camera access if video is true). */
  inCall(on: boolean, video: boolean): void;
  /** Request Android notification permission if we do not have it yet. */
  requestPermission(): void;
}
