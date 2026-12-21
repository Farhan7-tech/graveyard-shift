# Checklist

Updated 21 December 2026. Milestones below record the original campaign. See [open issues](BLOCKERS.md) for remaining engineering work.

## P0 milestones
- [x] G1 (17 Dec): target builds; stable mutation keys over two baseline runs; restricted Tirion edit; Omega resumes across three interruption points; gate results or blocker recorded. All parts are evidenced (the gate on this repo's main was OK at 0a7e78b). The fork's first SonarQube analysis ran on 2026-12-18; the initial gate on the fork was NONE before new code arrived (see EXPERIMENTS.md, Day 2).
- [x] G2 (18 Dec): at least one verified test replays successfully; ten groups measured (see EXPERIMENTS.md, Day 2)
- [x] G3 (19 Dec target). Outcomes verified by 20 Dec. Fork PR #8 passed at its final head. The [fresh-checkout drill](docs/windows-verification.md) passed. See the [run log and report](docs/official-campaign.md#evidence-index).
- [x] G4 (20 Dec target). Crew ran 7 h 05 min 38 s with zero crash recoveries. See the [campaign timeline](docs/official-campaign.md#timeline-utc-2026-12-18), [owner attestation](README.md#attestations) and [corrected Gazette](runs/gs-official-20261218/gazette-corrected/gazette.md).

## Foundation (done)
- [x] Repository skeleton, license, NOTICE, ignore rules, `.env.example`
- [x] `tirionChildEnv` and `redactSecrets` with tests
- [x] Tirion session evidence recorder with tests

## Durable Omega foundation
- [x] SQLite ledger (WAL, synchronous=FULL, fencing-token leases) with tests
- [x] Append-only redacted JSONL log with torn-tail handling; atomic file writes
- [x] Per-item Omega workflow (select, verify, publish, report) with a checkpoint-per-superstep saver
- [x] Reconcile-before-act Git ref publish (created, reused, parked on conflict)
- [x] Coordinator and CLI (`run`, `status`) restartable with the same command
- [x] Recovery drill `npm run drill`: three interruption points killed with SIGKILL, restarted; evidence in `evidence/recovery/` ([native Windows](docs/windows-verification.md), 3 scenarios and 56/56 assertions)
- [x] Recovery drill in a [Linux container](evidence/recovery/2026-12-17T14-50-36-384Z.json)
- [x] Drill against the real crew (Triager, Writer, Verifier) instead of the local fixture workflow: 20 of 20 checks, `evidence/recovery/2026-12-17T19-43-18-038Z-crew.json`

## G1 evidence (2026-12-17)
- [x] Target builds and passes its tests (see EXPERIMENTS.md)
- [x] Official PIT baseline on explicit DEFAULTS, two stable runs: `evidence/pit/20261217T140932Z-baseline.json`
- [x] Restricted Writer: four forbidden actions each attempted and denied, tree unchanged
- [x] Recovery drill, first version: three interruption points passed outside the sandbox (`evidence/recovery/2026-12-17T14-18-44-602Z.json`)
- [x] SonarQube feedback loop run once: gate ERROR on d17115f, fixed, gate OK on f406e90
- [x] SonarQube gate on PR 1: head 5e642c9 passed the gate (earlier head d958838 failed, 38 findings)
- [x] Official recovery drill evidence for 5e642c9: `evidence/recovery/2026-12-17T15-42-50-744Z.json` (Windows), `evidence/recovery/2026-12-17T14-50-36-384Z.json` (Linux container)
- [x] G1 main gate passed at `0a7e78b` (see G1 above).

## Event submission
- [x] Public repository with [license](LICENSE), [setup](README.md#setup-and-commands) and [AI disclosures](README.md#ai-tools-disclosure)
- [x] [Sanitized log](runs/gs-official-20261218/run.sanitized.jsonl) spans the six-hour requirement. Read-only monitoring is disclosed in the owner attestation.
- [x] Recovery demonstrated in the [coordinator drill](docs/windows-verification.md) and included in the private review cut.
- [x] [SonarQube Cloud main gate](https://sonarcloud.io/summary/overall?id=Farhan7-tech_graveyard-shift&branch=main) passed on [the PR #4 merge at `6a41856`](https://github.com/Farhan7-tech/graveyard-shift/runs/156307828494) on 20 December.
- [x] Narrated review cut prepared, 175 seconds.
- [x] Owner completed the video privacy review.
- [ ] Supply the hosted demo link and check signed-out playback.
- [ ] Sponsor feedback form
- [ ] Submission confirmation recorded

## Post-campaign
See [official results](docs/official-campaign.md) for campaign figures and [Windows verification](docs/windows-verification.md) for the later replay.
- [x] Official campaign `gs-official-20261218` ran: crew 7 h 05 min 38 s, 8 h 07 min 30 s with the Gatekeeper phase; 72 distinct kills (57 final-certified + 15 provisional); 31 changes in 19 files
- [x] 16 tests-only draft PRs on our fork (#2 to #17), SonarQube gate OK at each exact head; 0 PRs on upstream Apache
- [x] 23 of 23 final certificates replayed independently (INTEGRITY, REPRODUCED, EXTERNAL all PASS)
- [x] Official example replayed from a fresh public clone: PASS in 67 s with the verifier cached (`certificates/official-20261218/wi_8a63dc648dc3f429`)
- [x] [Windows full replay](docs/windows-verification.md) passed after rebuilding the missing verifier image.
- [x] Sanitized run log, certificate manifest and corrected Gazette committed under `runs/gs-official-20261218/`
- [x] README, `certificates/README.md`, `docs/official-campaign.md` and `docs/demo-shot-list.md` updated or written
- [ ] 3 blocked classes (`GenericTypeValidator`, `ValidatorResources`, `routines.DomainValidator`): 15 kills stay provisional; post-run revalidation reissued 5 certificates (not published, EXTERNAL unavailable)
- [x] Statement of human non-intervention during the official campaign: confirmed by the owner on 2026-12-19, with read-only monitoring disclosed (README, "Attestations")
- [x] No employer materials used: confirmed by the owner on 2026-12-19
- [x] SonarQube gate on graveyard-shift PR #3 (integration PR, contains PR #2): OK at `94b88cb` on 2026-12-19
- [x] PR #3 integrated at `818fa695`. [PR #4](https://github.com/Farhan7-tech/graveyard-shift/pull/4) added the [morning summary](docs/morning-report.md) and Windows verification at `6a41856`.
- [x] Review cut includes recovery. The Gatekeeper phase has no live footage.
- [ ] Writer policy guidance matches the enforcement (42 of 86 rejections on the license-header rule, 34 on reflection)
- [ ] Items failing on class names containing `$` (7 items)
