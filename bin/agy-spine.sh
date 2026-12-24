#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE="$(cd "$SCRIPT_DIR/.." && pwd)/dist/agy-live-compact.mjs"
exec node --no-warnings "$BUNDLE" cli bridge run -- "$@"
