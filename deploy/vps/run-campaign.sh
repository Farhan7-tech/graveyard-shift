#!/usr/bin/env bash
# Runs one campaign start: crew run (resume-safe), crew gatekeeper (when it exists; never fails the run), then the gazette.
# Started by graveyard-campaign.service; settings come from %h/.config/graveyard-shift/campaign.env:
#   CAMPAIGN   campaign id                                  STATE      state name inside the work root
#   TARGET     target clone name inside the work root       BASELINE   baseline name inside the work root, or "fresh"
#   LIMIT_USD  hard spend limit of the campaign
# Optional: OPENING_USD, CLASSES (space separated simple class names), BASELINE_TESTS, CREW_EXTRA_ARGS.
# Everything goes to stdout (journald). No secret is printed: the environment is never dumped and `set -x` is never used.
set -euo pipefail

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

require() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    log "run-campaign: $name is not set in campaign.env"
    exit 2
  fi
}

require CAMPAIGN
require STATE
require TARGET
require BASELINE
require LIMIT_USD

cd "$(dirname "$0")/../.."
log "run-campaign: campaign=$CAMPAIGN state=$STATE target=$TARGET baseline=$BASELINE limit_usd=$LIMIT_USD"

args=(run --campaign "$CAMPAIGN" --state "$STATE" --target "$TARGET" --baseline "$BASELINE" --limit-usd "$LIMIT_USD")
if [ -n "${OPENING_USD:-}" ]; then args+=(--opening-usd "$OPENING_USD"); fi
if [ -n "${BASELINE_TESTS:-}" ]; then args+=(--baseline-tests "$BASELINE_TESTS"); fi
for class in ${CLASSES:-}; do args+=(--class "$class"); done
# shellcheck disable=SC2206
if [ -n "${CREW_EXTRA_ARGS:-}" ]; then args+=(${CREW_EXTRA_ARGS}); fi

# 1. The crew. Its exit code is kept: a non-zero code lets systemd restart the unit, which resumes the campaign.
crew_status=0
npm run --silent crew -- "${args[@]}" || crew_status=$?
log "run-campaign: crew run exited with $crew_status"

# 2. The Gatekeeper, only when this checkout has it (the crew's usage text names the command). It never fails the run.
usage="$(npm run --silent crew 2>&1 || true)"
if grep -q 'crew gatekeeper' <<<"$usage"; then
  gate_status=0
  npm run --silent crew -- gatekeeper --campaign "$CAMPAIGN" --state "$STATE" || gate_status=$?
  log "run-campaign: crew gatekeeper exited with $gate_status (does not affect the run)"
else
  log "run-campaign: crew gatekeeper is not available in this checkout; skipped"
fi

# 3. The Gazette, from the genuine ledgers and logs. A failure here is reported but never changes the run's result.
gazette_args=(--state "$STATE")
if [ "$BASELINE" != "fresh" ]; then gazette_args+=(--baseline "$BASELINE"); fi
gazette_status=0
npm run --silent gazette -- "${gazette_args[@]}" || gazette_status=$?
log "run-campaign: gazette exited with $gazette_status"

exit "$crew_status"
