#!/usr/bin/env bash
# Replay a Proof-of-Kill certificate: thin wrapper around scripts/verify-certificate.ts.
# Usage: scripts/verify-certificate.sh <certificate-directory-name> [--integrity-only] [--clone <name>]
set -euo pipefail
cd "$(dirname "$0")/.."
exec npx tsx scripts/verify-certificate.ts "$@"
