#!/usr/bin/env bash
# Runs one campaign start: crew run (resume-safe), then the Gatekeeper (never fails the run), then the gazette.
# Started by graveyard-campaign.service; settings come from %h/.config/graveyard-shift/campaign.env:
#   CAMPAIGN   campaign id                                  STATE      state name inside the work root
#   TARGET     target clone name inside the work root       BASELINE   baseline name inside the work root, or "fresh"
#   LIMIT_USD  hard spend limit of the campaign
# Optional: TARGET_CONFIG (file name inside config/, default target.json; pinned to the campaign on its first start),
#           OPENING_USD, CLASSES (space separated simple class names), BASELINE_TESTS, CREW_EXTRA_ARGS.
# Everything goes to stdout (journald). No secret is printed: the environment is never dumped and `set -x` is never used.
#
# Exit codes of `crew run`: 0 every item finished; 1 some item failed or was parked (a normal end of the pass: the
# campaign is complete and the failures are in the report); 2 usage or configuration error; 3 another process holds the
# campaign. Only 0 and 1 are completion. A crew killed by a signal (OOM kill, for example) is an abnormal termination:
# this script then ends by the same signal, so systemd's Restart=on-abnormal restarts the unit and the campaign resumes.
set -euo pipefail

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

require() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    log "run-campaign: $name is not set in campaign.env"
    exit 2
  fi
}

require CAMPAIGN
require STATE
require TARGET
require BASELINE
require LIMIT_USD
TARGET_CONFIG="${TARGET_CONFIG:-target.json}"

cd "$(dirname "$0")/../.."
log "run-campaign: campaign=$CAMPAIGN state=$STATE target=$TARGET target_config=$TARGET_CONFIG baseline=$BASELINE limit_usd=$LIMIT_USD"

args=(run --campaign "$CAMPAIGN" --state "$STATE" --target "$TARGET" --target-config "$TARGET_CONFIG" --baseline "$BASELINE" --limit-usd "$LIMIT_USD")
if [[ -n "${OPENING_USD:-}" ]]; then args+=(--opening-usd "$OPENING_USD"); fi
if [[ -n "${BASELINE_TESTS:-}" ]]; then args+=(--baseline-tests "$BASELINE_TESTS"); fi
for class in ${CLASSES:-}; do args+=(--class "$class"); done
# shellcheck disable=SC2206
if [[ -n "${CREW_EXTRA_ARGS:-}" ]]; then args+=(${CREW_EXTRA_ARGS}); fi

# 1. The crew.
crew_status=0
npm run --silent crew -- "${args[@]}" || crew_status=$?
log "run-campaign: crew run exited with $crew_status"

if [[ "$crew_status" -gt 128 ]]; then
  # Killed by a signal: end the same way, so the unit counts it as abnormal and restarts (which resumes the campaign).
  signal=$((crew_status - 128))
  log "run-campaign: the crew was killed by signal $signal; ending by the same signal"
  kill -s "$signal" "$$"
  sleep 5
  exit "$crew_status"
fi

# 2. The Gatekeeper, only after a normal end of the crew (0, or 1 for failed or parked items). It never fails the run.
case "$crew_status" in
  0 | 1)
    gate_args=(--state "$STATE" --target "$TARGET" --target-config "$TARGET_CONFIG")
    if [[ "$BASELINE" != "fresh" ]]; then gate_args+=(--baseline "$BASELINE"); fi
    if [[ -n "${BASELINE_TESTS:-}" ]]; then gate_args+=(--baseline-tests "$BASELINE_TESTS"); fi
    gate_status=0
    npx tsx scripts/gatekeeper.ts "${gate_args[@]}" || gate_status=$?
    log "run-campaign: gatekeeper exited with $gate_status (does not affect the run)"
    ;;
  *)
    log "run-campaign: the crew did not end normally (exit $crew_status); the gatekeeper is skipped"
    ;;
esac

# 3. The Gazette, from the genuine ledgers and logs. A failure here is reported but never changes the run's result.
gazette_args=(--state "$STATE")
if [[ "$BASELINE" != "fresh" ]]; then gazette_args+=(--baseline "$BASELINE"); fi
# Only a completed pass may notify. Configuration/lease errors can refer to stale or active state.
if [[ "$crew_status" == 0 || "$crew_status" == 1 ]]; then
  gazette_args+=(--crew-exit "$crew_status" --gate-exit "$gate_status")
  if [[ "${GAZETTE_NOTIFY:-}" == discord ]]; then gazette_args+=(--notify); fi
fi
gazette_status=0
npm run --silent gazette -- "${gazette_args[@]}" || gazette_status=$?
log "run-campaign: gazette exited with $gazette_status"

# 0 and 1 are completion: the unit ends cleanly and is not restarted. Any other code is a failure a person looks at.
case "$crew_status" in
  0 | 1) exit 0 ;;
  *) exit "$crew_status" ;;
esac
