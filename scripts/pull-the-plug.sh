#!/usr/bin/env bash
# Recovery drill: thin wrapper around scripts/pull-the-plug.ts (same as `npm run drill`).
set -euo pipefail
cd "$(dirname "$0")/.."
exec npx tsx scripts/pull-the-plug.ts "$@"
