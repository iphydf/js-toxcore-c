#!/usr/bin/env bash
# Build the JS Tox APK for phones (arm64-v8a) and the emulator (x86_64) into
# OUT. This should be run inside android/shell.nix:
#
#   android/build.sh OUT.apk
#
# Prebuilt toxcore libraries for all target ABIs are read from TOXCORE_ANDROID
# (e.g. TOXCORE_ANDROID/arm64-v8a), which shell.nix sets automatically.
#
# We build the binding's TypeScript output in the repository root first. This
# produces a release APK (bundling JS directly so no dev server is needed),
# but it is still debuggable and signed with the Android debug key.
set -euo pipefail

out=$(realpath -m "$1")
here=$(cd "$(dirname "$0")" && pwd)
app=$(dirname "$here")
root=$(dirname "$(dirname "$app")")
abis=(arm64-v8a x86_64)

# Build the binding into dist/. The app imports the compiled output from there.
(cd "$root" && npm ci --ignore-scripts && npm run build)
# Install the patched nitro-ui-runtime and generate .nitro/android.
(cd "$app" && bun install)
(cd "$here" && gradle --no-daemon :app:assembleRelease -PnitroUIAbis="$(IFS=,; echo "${abis[*]}")")
cp "$here/app/build/outputs/apk/release/app-release.apk" "$out"
