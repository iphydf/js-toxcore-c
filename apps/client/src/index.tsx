// This must be imported before everything else (see earlyGlobals.ts for details).
import "./earlyGlobals.ts";
import "nitro-ui-runtime";
import { Background } from "app-background";
import { Tox } from "js-toxcore-c";
import { MMKV } from "nitro-mmkv";
import { Application, renderRoot, ViewController, Window } from "nitro-ui-renderer";
import { createElement } from "react";

import { App } from "./App.tsx";
import { device } from "./device.ts";
import { callMedia } from "./media.ts";
import { LinkedSession } from "./linked.ts";
import { bootstrap } from "./node.ts";
import { builtInNodes } from "./nodes.ts";
import { Profiles } from "./profiles.ts";
import { LocalSession, type Files, type Network } from "./session.ts";
import { Stopwatch } from "./stopwatch.ts";

const startup = new Stopwatch("app", (message) => console.info(message));

const background = new Background();

/** Session adapter for device file operations. */
const files: Files = {
  openRead: (uri) => device.openRead(uri),
  openWrite: (path) => device.openWrite(path),
  read: (handle, position, length) => new Uint8Array(device.read(handle, position, length)),
  write: (handle, position, data) =>
    device.write(handle, position, data.slice().buffer as ArrayBuffer),
  close: (handle) => device.close(handle),
  sizeOf: (path) => device.sizeOf(path),
  remove: (path) => device.remove(path),
  rename: (from, to) => device.rename(from, to),
};

const network: Network = {
  open: (options) =>
    new Tox({
      ...options,
      // Forward toxcore logs to console (which sends them to logcat) so connection failures can be diagnosed.
      logCallback: (level, file, line, func, message) => {
        // Some builds of toxcore also log each packet.
        if (level !== "TRACE" && level !== "DEBUG") {
          console.info(`toxcore ${level} ${file}:${line} ${func}: ${message}`);
        }
      },
    }),
  bootstrap: (tox, nodes) => bootstrap(tox, [...nodes, ...builtInNodes]),
};

const profiles = new Profiles({
  storage: (id) => new MMKV({ id }),
  start: (store, platform) =>
    store.link === undefined
      ? new LocalSession(store, network, platform)
      : new LinkedSession(store, network, platform),
  platform: {
    get visible() {
      return background.visible;
    },
    deviceName: background.deviceName,
    osName: background.osName,
    files,
    dir: `${device.filesDir}/profiles`,
    media: callMedia((on, video) => background.inCall(on, video)),
    ring: (tag, title, video) => background.ring(tag, title, video),
    setStayConnected: (stayConnected) => {
      background.stayConnected = stayConnected;
    },
    notify: (tag, title, text) => background.notify(tag, title, text),
    cancel: (tag) => background.cancel(tag),
    log: (message) => console.info(message),
    random: (length) => new Uint8Array(device.randomBytes(length)),
  },
});
startup.step("profiles started");
background.onVisibleChanged = (visible) => {
  if (visible) {
    profiles.onScreen();
  }
};
background.requestPermission();

Application.registerRoot((scene) => {
  const controller = new ViewController();
  const window = new Window(scene, controller);
  renderRoot(
    createElement(App, {
      profiles,
      onReady: (opener) => {
        background.onOpen = (tag) => opener.openChat(tag);
        background.onCall = (tag, answer) => opener.answer(tag.slice(0, tag.indexOf("/")), answer);
        device.onShared = (shared) => {
          const texts = shared.text === "" ? [] : [shared.text];
          opener.share(
            texts,
            shared.files.map((f) => ({ uri: f.uri, name: f.name, size: f.size }))
          );
        };
      },
    }),
    controller
  );
  startup.step("first screen");
  return window;
});
