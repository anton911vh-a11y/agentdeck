#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# Stage bundled Relay payload inside Android assets so users can deploy new VPS hosts directly from the app.
DEPLOY_ASSETS="$ROOT_DIR/android/app/src/main/assets/deploy"
if [[ ! -f "$ROOT_DIR/packages/relay/dist/relay.mjs" ]]; then
  npm --prefix "$ROOT_DIR" --workspace=@agentdeck/relay run build
fi
mkdir -p "$DEPLOY_ASSETS"
rm -f "$DEPLOY_ASSETS/relay-ws.tar.gz"
cp "$ROOT_DIR/packages/relay/dist/relay.mjs" "$DEPLOY_ASSETS/relay.mjs"
tar -cf "$DEPLOY_ASSETS/relay-ws.tar" -C "$ROOT_DIR/node_modules" ws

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

./gradlew assembleDebug "$@"

mkdir -p ../dist
cp app/build/outputs/apk/debug/app-debug.apk ../dist/agentdeck-debug.apk
echo "APK: $(pwd)/app/build/outputs/apk/debug/app-debug.apk"
echo "Copy: $(cd .. && pwd)/dist/agentdeck-debug.apk"
