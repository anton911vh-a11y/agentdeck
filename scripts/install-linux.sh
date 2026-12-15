#!/usr/bin/env bash
set -euo pipefail

CODE=""
RELAY=""
NAME="$(hostname -s 2>/dev/null || hostname || echo linux-host)"
BUNDLE_URL=""
FORCE_SYSTEM=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --code|-c) CODE="${2:-}"; shift 2 ;;
    --relay|-r) RELAY="${2:-}"; shift 2 ;;
    --name|-n) NAME="${2:-}"; shift 2 ;;
    --bundle-url) BUNDLE_URL="${2:-}"; shift 2 ;;
    --system) FORCE_SYSTEM=1; shift ;;
    --help|-h)
      echo "Usage: install-linux.sh [--code <PAIR_CODE>] [--relay <URL>] [--name <HOST_NAME>] [--system]"
      exit 0
      ;;
    *)
      if [[ -z "$CODE" && "$1" != -* ]]; then
        CODE="$1"
        shift
      else
        echo "Unknown argument: $1" >&2
        exit 1
      fi
      ;;
  esac
done

RELAY_URL="${RELAY%/}"
FALLBACK_BUNDLE_URL="https://github.com/anton911vh-a11y/agentdeck/releases/latest/download/agentdeck-host-linux.tar.gz"
FALLBACK_VERSION_URL="https://github.com/anton911vh-a11y/agentdeck/releases/latest/download/version.json"

SUDO=""
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  fi
fi

TARGET_USER="${SUDO_USER:-${USER:-$(id -un)}}"
TARGET_HOME="$(getent passwd "$TARGET_USER" 2>/dev/null | cut -d: -f6 || echo "$HOME")"
if [[ -z "$TARGET_HOME" ]]; then
  TARGET_HOME="$HOME"
fi

verify_sha256() {
  local expected="$1"
  local file="$2"
  local actual
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  else
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  fi
  if [[ "${actual,,}" != "${expected,,}" ]]; then
    echo "SHA-256 verification failed for $file (expected $expected, got $actual)" >&2
    return 1
  fi
}

node_major() {
  if ! command -v node >/dev/null 2>&1; then
    echo 0
    return
  fi
  node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || echo 0
}

export PATH="/usr/local/bin:$PATH"
echo "Checking Node.js (>= 22)..."
MAJOR="$(node_major)"
if [[ "$MAJOR" -lt 22 ]]; then
  ARCH_RAW="$(uname -m)"
  case "$ARCH_RAW" in
    x86_64|amd64) NODE_ARCH="x64" ;;
    aarch64|arm64) NODE_ARCH="arm64" ;;
    *)
      echo "Unsupported architecture for automatic Node.js install: $ARCH_RAW" >&2
      exit 1
      ;;
  esac
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO apt-get update -qq
    $SUDO apt-get install -y -qq ca-certificates curl tar xz-utils
  elif command -v dnf >/dev/null 2>&1; then
    $SUDO dnf install -y -q ca-certificates curl tar xz
  elif command -v yum >/dev/null 2>&1; then
    $SUDO yum install -y -q ca-certificates curl tar xz
  fi
  NODE_VER="v22.14.0"
  NODE_TAR="node-${NODE_VER}-linux-${NODE_ARCH}.tar.xz"
  NODE_TMP_DIR="$(mktemp -d /tmp/agentdeck-node.XXXXXX)"
  echo "Downloading verified Node.js ${NODE_VER} (${NODE_ARCH}) from nodejs.org..."
  curl -fsSL --connect-timeout 20 --max-time 120 "https://nodejs.org/dist/${NODE_VER}/SHASUMS256.txt" -o "$NODE_TMP_DIR/SHASUMS256.txt"
  curl -fsSL --connect-timeout 20 --max-time 300 "https://nodejs.org/dist/${NODE_VER}/${NODE_TAR}" -o "$NODE_TMP_DIR/${NODE_TAR}"
  NODE_EXPECTED_SHA="$(grep "  ${NODE_TAR}\$" "$NODE_TMP_DIR/SHASUMS256.txt" | awk '{print $1}')"
  if [[ -z "$NODE_EXPECTED_SHA" ]]; then
    rm -rf "$NODE_TMP_DIR"
    echo "Could not find SHA-256 checksum for ${NODE_TAR}" >&2
    exit 1
  fi
  verify_sha256 "$NODE_EXPECTED_SHA" "$NODE_TMP_DIR/${NODE_TAR}"
  $SUDO tar -xJf "$NODE_TMP_DIR/${NODE_TAR}" --strip-components=1 -C /usr/local
  rm -rf "$NODE_TMP_DIR"
  MAJOR="$(node_major)"
  if [[ "$MAJOR" -lt 22 ]]; then
    echo "Node.js >= 22 is required. Install Node.js 22 LTS and re-run." >&2
    exit 1
  fi
fi

SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/../apps/host-agent/package.json" ]]; then
  REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
  cd "$REPO_ROOT"
  if [[ ! -d "$REPO_ROOT/node_modules" ]]; then
    echo "Installing npm dependencies..."
    npm install
  fi
  echo "Building AgentDeck host-agent..."
  npm run build -w @agentdeck/host-agent
  INSTALL_DIR="$REPO_ROOT"
  ENTRYPOINT="$REPO_ROOT/apps/host-agent/bin/agentdeck-host.mjs"
else
  if [[ "${EUID:-$(id -u)}" -eq 0 && "$TARGET_USER" == "root" ]]; then
    INSTALL_DIR="/opt/agentdeck-host"
  elif [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    INSTALL_DIR="/opt/agentdeck-host"
  else
    INSTALL_DIR="${XDG_DATA_HOME:-$TARGET_HOME/.local/share}/agentdeck/host"
  fi
  mkdir -p "$INSTALL_DIR"

  # Stop running service cleanly if upgrading in place
  systemctl --user stop agentdeck-host.service >/dev/null 2>&1 || true
  if systemctl is-active --quiet agentdeck-host.service >/dev/null 2>&1; then
    $SUDO systemctl stop agentdeck-host.service >/dev/null 2>&1 || true
  fi

  if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/bin/agentdeck-host.mjs" && -f "$SCRIPT_DIR/dist/host-agent.mjs" ]]; then
    if [[ "$SCRIPT_DIR" != "$INSTALL_DIR" ]]; then
      echo "Copying standalone AgentDeck Host to $INSTALL_DIR..."
      cp -a "$SCRIPT_DIR/." "$INSTALL_DIR/"
    fi
  else
    TMP_TGZ="$(mktemp /tmp/agentdeck-host-linux.XXXXXX.tar.gz)"
    TMP_VER="$(mktemp /tmp/agentdeck-version.XXXXXX.json)"
    trap 'rm -f "$TMP_TGZ" "$TMP_VER"' EXIT
    VERSION_URL=""
    if [[ -n "$BUNDLE_URL" ]]; then
      PRIMARY_URL="$BUNDLE_URL"
    elif [[ -n "$RELAY_URL" ]]; then
      PRIMARY_URL="$RELAY_URL/download/agentdeck-host-linux.tar.gz"
      VERSION_URL="$RELAY_URL/download/version.json"
    else
      PRIMARY_URL="$FALLBACK_BUNDLE_URL"
      VERSION_URL="$FALLBACK_VERSION_URL"
    fi
    echo "Downloading AgentDeck Host from $PRIMARY_URL..."
    if ! curl -fsSL --connect-timeout 20 --max-time 90 "$PRIMARY_URL" -o "$TMP_TGZ"; then
      echo "Primary download failed, trying GitHub Releases..."
      curl -fsSL --connect-timeout 20 --max-time 90 "$FALLBACK_BUNDLE_URL" -o "$TMP_TGZ"
      VERSION_URL="$FALLBACK_VERSION_URL"
    fi
    if [[ -n "$VERSION_URL" ]] && curl -fsSL --connect-timeout 15 --max-time 30 "$VERSION_URL" -o "$TMP_VER"; then
      BUNDLE_SHA="$(node -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const s=j.linuxBundleSha256;if(typeof s==="string"&&/^[0-9a-f]{64}$/i.test(s))process.stdout.write(s);}catch{}' "$TMP_VER" || true)"
      if [[ -n "$BUNDLE_SHA" ]]; then
        echo "Verifying host bundle SHA-256..."
        verify_sha256 "$BUNDLE_SHA" "$TMP_TGZ"
      fi
    fi
    echo "Extracting AgentDeck Host to $INSTALL_DIR..."
    tar -xzf "$TMP_TGZ" -C "$INSTALL_DIR"
  fi

  cd "$INSTALL_DIR"
  ENTRYPOINT="$INSTALL_DIR/bin/agentdeck-host.mjs"
  if [[ ! -f "$ENTRYPOINT" ]]; then
    echo "Installer package is incomplete: missing $ENTRYPOINT" >&2
    exit 1
  fi
fi

AGENT_HOME="${AGENTDECK_HOME:-$TARGET_HOME/.agentdeck}"
CONFIG_FILE="$AGENT_HOME/config.json"

if [[ -n "$CODE" ]]; then
  if [[ -z "$RELAY_URL" ]]; then
    echo "Relay URL is required when pairing. Run with --code <CODE> --relay https://your-relay.example:8444" >&2
    exit 1
  fi
  echo "Pairing Linux host '$NAME' with $RELAY_URL..."
  HOME="$TARGET_HOME" AGENTDECK_HOME="$AGENT_HOME" node "$ENTRYPOINT" pair "$CODE" --relay "$RELAY_URL" --name "$NAME"
elif [[ ! -f "$CONFIG_FILE" ]]; then
  echo "Pairing code and Relay URL are required for initial setup. Run with --code <CODE> --relay https://your-relay.example:8444" >&2
  exit 1
else
  echo "Existing pairing found at $CONFIG_FILE; upgrading daemon..."
fi

if [[ "${EUID:-$(id -u)}" -eq 0 && "$TARGET_USER" != "root" && -d "$AGENT_HOME" ]]; then
  TARGET_GROUP="$(id -gn "$TARGET_USER" 2>/dev/null || echo "$TARGET_USER")"
  chown -R "$TARGET_USER:$TARGET_GROUP" "$AGENT_HOME"
fi

install_system_unit() {
  local node_bin unit_path
  node_bin="$(command -v node)"
  unit_path="/etc/systemd/system/agentdeck-host.service"
  echo "Installing system systemd service ($unit_path) for user $TARGET_USER..."
  $SUDO tee "$unit_path" >/dev/null <<EOF
[Unit]
Description=AgentDeck host daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$TARGET_USER
WorkingDirectory=$INSTALL_DIR
Environment="HOME=$TARGET_HOME"
Environment="AGENTDECK_HOME=$AGENT_HOME"
Environment="PATH=$PATH"
ExecStart=$node_bin $ENTRYPOINT run
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now agentdeck-host.service
}

if [[ "$FORCE_SYSTEM" -eq 0 && "${EUID:-$(id -u)}" -ne 0 ]] && systemctl --user status >/dev/null 2>&1; then
  echo "Installing user systemd service (agentdeck-host.service)..."
  HOME="$TARGET_HOME" AGENTDECK_HOME="$AGENT_HOME" node "$ENTRYPOINT" install-service --start
  if command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "$TARGET_USER" >/dev/null 2>&1 || true
  fi
else
  install_system_unit
fi

echo ""
echo "AgentDeck Host is installed and running on Linux!"
echo "Status check: AGENTDECK_HOME=\"$AGENT_HOME\" node \"$ENTRYPOINT\" status"
