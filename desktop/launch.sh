#!/usr/bin/env sh
# Decepticon Desktop launcher (macOS / Linux).
#
# Same flow as launch.ps1: preflight, first-run install, open browser,
# stay in the foreground until Ctrl+C.

set -eu
cd "$(dirname "$0")"

say()  { printf '[decepticon-desktop] %s\n' "$*"; }
warn() { printf '[decepticon-desktop] %s\n' "$*" >&2; }
die()  { warn "$*"; exit 1; }

command -v node >/dev/null 2>&1 || die 'Node.js (18+) is required. Install from https://nodejs.org/ and rerun.'
NODE_VER="$(node --version | sed 's/^v//')"
NODE_MAJOR="$(echo "$NODE_VER" | cut -d. -f1)"
if [ "$NODE_MAJOR" -lt 18 ] 2>/dev/null; then die "Node $NODE_VER is too old — need 18+."; fi
command -v npm >/dev/null 2>&1 || die 'npm is required (ships with Node.js).'

if ! command -v docker >/dev/null 2>&1; then
  warn 'docker not found on PATH — the Services tab will not work.'
else
  if ! docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then
    warn 'docker daemon is not reachable — start Docker Desktop / dockerd to use the Services tab.'
  fi
fi

PORT="${DECEPTICON_DESKTOP_PORT:-8765}"
case "$(uname -s 2>/dev/null)" in
  Darwin) OPEN_CMD='open' ;;
  *)      OPEN_CMD='xdg-open' ;;
esac

if [ ! -d node_modules ]; then
  say 'first run: installing dependencies (npm install)...'
  npm install --no-audit --no-fund --loglevel=error || die 'npm install failed. Behind a corporate proxy? Set HTTPS_PROXY / HTTP_PROXY and rerun.'
fi

cat <<EOF

Decepticon Desktop
  UI:     http://127.0.0.1:$PORT/
  helper: $(pwd)

Press Ctrl+C in this window to stop the helper.

EOF

( sleep 1; command -v "$OPEN_CMD" >/dev/null 2>&1 && "$OPEN_CMD" "http://127.0.0.1:$PORT/" >/dev/null 2>&1 || true ) &

exec node ./server.js
