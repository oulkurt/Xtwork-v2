#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

NODE_VERSION="$(sed -n 's/.*"node"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' upstream.lock | head -n 1)"
GO_VERSION="$(awk '$1 == "go" { print $2; exit }' plugin-host/go.mod)"

if [ "$(uname -s)" = "Linux" ]; then
  mkdir -p "$HOME/.local"
  if [ -f "$HOME/.bashrc" ]; then
    sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
  fi

  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64)
      NODE_ARCH="x64"
      GO_ARCH="amd64"
      ;;
    aarch64|arm64)
      NODE_ARCH="arm64"
      GO_ARCH="arm64"
      ;;
    *)
      echo "Unsupported Linux architecture: $ARCH" >&2
      exit 1
      ;;
  esac

  NODE_DIR="$HOME/.local/node-v${NODE_VERSION}"
  if [ ! -x "$NODE_DIR/bin/node" ] || [ "$("$NODE_DIR/bin/node" -v)" != "v${NODE_VERSION}" ]; then
    rm -rf "$NODE_DIR" "${NODE_DIR}.tmp"
    mkdir -p "${NODE_DIR}.tmp"
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
      | tar -xJ -C "${NODE_DIR}.tmp" --strip-components=1
    mv "${NODE_DIR}.tmp" "$NODE_DIR"
  fi

  GO_DIR="$HOME/.local/go-${GO_VERSION}"
  if [ ! -x "$GO_DIR/bin/go" ] || ! "$GO_DIR/bin/go" version | grep -q "go${GO_VERSION}"; then
    rm -rf "$GO_DIR" "${GO_DIR}.tmp"
    mkdir -p "${GO_DIR}.tmp"
    curl -fsSL "https://dl.google.com/go/go${GO_VERSION}.linux-${GO_ARCH}.tar.gz" \
      | tar -xz -C "${GO_DIR}.tmp" --strip-components=1
    mv "${GO_DIR}.tmp" "$GO_DIR"
  fi

  EXPORT_LINE="export PATH=\"\$HOME/.local/node-v${NODE_VERSION}/bin:\$HOME/.local/go-${GO_VERSION}/bin:\$HOME/go/bin:\$PATH\""
  touch "$HOME/.bashrc"
  grep -qxF "$EXPORT_LINE" "$HOME/.bashrc" || echo "$EXPORT_LINE" >> "$HOME/.bashrc"
  export PATH="$NODE_DIR/bin:$GO_DIR/bin:$HOME/go/bin:$PATH"
fi

if ! command -v pnpm >/dev/null 2>&1; then
  npm install -g pnpm --no-audit --no-fund
fi

(cd im-bridge && npm ci --ignore-scripts --no-audit --no-fund)

mkdir -p .build/pi-probe
cp runtime/pi/package.json runtime/pi/package-lock.json .build/pi-probe/
(cd .build/pi-probe && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)

(cd plugin-host && go mod download)
(cd shell && go mod download)

node scripts/prepare.mjs
(cd .build/t3code && CI=true pnpm install --frozen-lockfile)
(cd .build/t3code && pnpm --filter @t3tools/web exec playwright install chromium)
