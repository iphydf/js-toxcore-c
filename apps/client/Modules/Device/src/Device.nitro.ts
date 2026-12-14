import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/Device";

/** Metadata for a file selected by the user or shared from another app. */
export interface PickedFile {
  uri: string;
  name: string;
  size: number;
  /** MIME type string (empty if unknown). */
  type: string;
}

export interface Shared {
  text: string;
  files: PickedFile[];
}

/** Geographic coordinates (in degrees). */
export interface Place {
  latitude: number;
  longitude: number;
}

/** Native bridge for clipboard, intents, file I/O, camera, and location access. */
@Android({ language: "kotlin", implementation: { className: "HybridDevice" } })
export declare class Device extends HybridObject {
  public constructor();
  readonly filesDir: string;
  /** This callback is called when another app shares text or files with us. */
  onShared?: (shared: Shared) => void;
  /** Copy plain text to the system clipboard. */
  copy(text: string): void;
  /** Open a URL in an external app. It returns false if no app can handle the URL. */
  open(url: string): boolean;
  /** Open the system share sheet for plain text. */
  share(text: string): void;
  /** Let the user pick files. It returns an empty array if the user cancels. */
  pickFiles(): Promise<PickedFile[]>;
  /** Take a photo with the camera and save it to `path`. It returns false if the user cancels or denies permission. */
  takePicture(path: string): Promise<boolean>;
  /** Get the current device location. It returns undefined if location is unavailable or we do not have permission. */
  findPlace(): Promise<Place | undefined>;
  /** Open a content URI or filesystem path for reading and return a file handle. */
  openRead(uri: string): number;
  /** Open a filesystem path for writing (creating parent directories and the file if needed). */
  openWrite(path: string): number;
  /** Read up to `length` bytes starting at `position`. */
  read(handle: number, position: number, length: number): ArrayBuffer;
  write(handle: number, position: number, data: ArrayBuffer): void;
  close(handle: number): void;
  /** Return the byte size of the file at `path`. It returns -1 if the file does not exist. */
  sizeOf(path: string): number;
  remove(path: string): void;
  /** Rename or move a file from `from` to `to` (replacing any existing file at `to`). */
  rename(from: string, to: string): void;
  /** Copy a file into Downloads and return the saved filename (Android may rename it, but we return the final name). */
  saveToDownloads(path: string, name: string): string;
  /** Open a local file in an external viewer app. It returns false if no app can open it. */
  view(path: string, type: string): boolean;
  /** Get cryptographically secure random bytes. */
  randomBytes(length: number): ArrayBuffer;
}
