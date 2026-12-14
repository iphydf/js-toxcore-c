# JS Tox

JS Tox is a Tox chat client for desktops and phones, built with
[NitroUI](https://github.com/margelo/nitro-ui) on top of the bindings in this
repository. It runs on Hermes, and the host loads the native Node-API addon
using `requireNodeAddon`.

The client supports friend requests, friend and group chats, nicknames, user
statuses (away and busy), and network settings. Outgoing messages are queued
until the recipient is online. Profiles and chat history are stored in
[nitro-mmkv](https://www.npmjs.com/package/nitro-mmkv).

You can run multiple profiles online at the same time. A linked profile acts as
an additional device for an account hosted on another device (the home device).
It synchronises account events using `js-toxcore-c/sync` and displays the
resulting chats, while the home device sends outgoing messages on its behalf.

The test suite runs two local client sessions against each other and tests a
linked profile against a minimal home session:

    bun run test

## Desktop

On Linux, we use `nitro-ui-linux` to run the app inside a Qt Quick window.
Build the binding first (`npm install && npm run build` in the repository root),
then run:

    bun install
    nitro-ui-linux run

## Android

The `android/` directory contains the Gradle project created by the NitroUI
template. Because NitroUI's Android runtime does not include Node-API support,
we patch it in `patches/` to add `requireNodeAddon` and compile the native
addons from `android/node-addons.cmake` alongside the runtime.

When "Stay connected" is enabled, a foreground service in `Modules/Background`
keeps the process alive in the background and posts notifications for new
messages (tapping a notification opens that chat).

Our runtime patch also preserves a single JS runtime for the lifetime of the
process. This allows Tox to continue running even after the Activity is
destroyed.

The `android/build.sh` script runs inside `android/shell.nix` (which provides
cross-compiled Android toxcore libraries from c-toxcore) to build an APK for
both phones and the emulator. Make sure the binding's TypeScript is built first:

    nix-shell android/shell.nix --run 'android/build.sh js-tox.apk'

This produces a release APK that bundles the JS code (so no dev server is
required). The build is still debuggable and signed with the Android debug key.

## Nodes

The client bootstraps using the built-in nodes in `src/nodes.ts`. Before each
release, run `tools/update-nodes` to refresh this list from nodes.tox.chat.

## Icons

The icons in `src/icons` are Google's Material Symbols (Apache 2.0). If we
import a new icon in the source, we need to run `tools/update-icons` to
regenerate all imported SVGs from the nixpkgs font.
