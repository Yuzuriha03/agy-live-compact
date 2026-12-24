#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE="$(cd "$SCRIPT_DIR/.." && pwd)/dist/agy-live-compact.mjs"
PORT="${SPINE_GATEWAY_PORT:-18765}"

node --no-warnings "$BUNDLE" cli bridge start >/dev/null
export CLOUD_CODE_URL="http://127.0.0.1:${PORT}"
export GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:${PORT}"

exec agy "$@"
