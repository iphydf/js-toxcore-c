#!/usr/bin/env bash
# Builds JS Tox's APK, for phones (arm64-v8a) and the emulator (x86_64), into
# OUT. Run it in android/shell.nix.
#
#   android/build.sh OUT.apk
#
# toxcore for each ABI comes from TOXCORE_ANDROID (TOXCORE_ANDROID/arm64-v8a,
# ...), which shell.nix sets.
#
# We build the binding's TypeScript first, in the root of this repository. The
# APK is a release build, so the bundle is in the APK and no dev server is
# needed. We still make it debuggable and sign it with the Android debug key.
set -euo pipefail

out=$(realpath -m "$1")
here=$(cd "$(dirname "$0")" && pwd)
app=$(dirname "$here")
root=$(dirname "$(dirname "$app")")
abis=(arm64-v8a x86_64)

# Build the binding into dist/ for the app.
(cd "$root" && npm ci --ignore-scripts && npm run build)
# Installs the patched nitro-ui-runtime and prepares .nitro/android.
(cd "$app" && bun install)
(cd "$here" && gradle --no-daemon :app:assembleRelease -PnitroUIAbis="$(IFS=,; echo "${abis[*]}")")
cp "$here/app/build/outputs/apk/release/app-release.apk" "$out"
