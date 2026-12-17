#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# Stage bundled Relay payload inside Android assets so users can deploy new VPS hosts directly from the app.
DEPLOY_ASSETS="$ROOT_DIR/android/app/src/main/assets/deploy"
DEPLOY_DOWNLOADS="$DEPLOY_ASSETS/downloads"
npm --prefix "$ROOT_DIR" --workspace=@agentdeck/relay run build
mkdir -p "$DEPLOY_ASSETS" "$DEPLOY_DOWNLOADS"
rm -f "$DEPLOY_ASSETS/relay-ws.tar.gz"
cp "$ROOT_DIR/packages/relay/dist/relay.mjs" "$DEPLOY_ASSETS/relay.mjs"
tar -cf "$DEPLOY_ASSETS/relay-ws.tar" -C "$ROOT_DIR/node_modules" ws

# Build host bundles/installers so VPS deployments can serve them from /download/*.
npm --prefix "$ROOT_DIR" --workspace=@agentdeck/host-agent run build
node "$ROOT_DIR/scripts/build-windows-bundle.mjs"
for file in install-windows.ps1 agentdeck-host-windows.zip install-linux.sh agentdeck-host-linux.tar.gz; do
  cp "$ROOT_DIR/dist/$file" "$DEPLOY_DOWNLOADS/$file"
done

cd "$ROOT_DIR/android"

# Prefer Android Studio's JBR (Java 21); fall back to JAVA_HOME if already set.
if [[ -z "${JAVA_HOME:-}" && -d "/Applications/Android Studio.app/Contents/jbr/Contents/Home" ]]; then
  export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
fi
if [[ -z "${ANDROID_HOME:-}" && -d "${HOME}/Library/Android/sdk" ]]; then
  export ANDROID_HOME="${HOME}/Library/Android/sdk"
fi
if [[ -n "${ANDROID_HOME:-}" ]]; then
  printf 'sdk.dir=%s\n' "${ANDROID_HOME}" > local.properties
fi

# Alpha: release build (non-debuggable), signed with the release keystore when available.
./gradlew assembleRelease "$@"

mkdir -p ../dist
cp app/build/outputs/apk/release/app-release.apk ../dist/agentdeck.apk
cd "$ROOT_DIR"
node scripts/write-version-manifest.mjs
echo "APK: $(pwd)/android/app/build/outputs/apk/release/app-release.apk"
echo "Copy: $(pwd)/dist/agentdeck.apk"