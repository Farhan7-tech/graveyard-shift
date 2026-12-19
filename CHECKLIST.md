# Checklist

Only items that exist today are ticked.

## P0 milestones
- [x] G1 (17 Dec): target builds; stable mutation keys over two baseline runs; restricted Tirion edit; Omega resumes across three interruption points; gate results or blocker recorded. All parts are evidenced (the gate on this repo's main is OK at 0a7e78b). The fork's first SonarQube analysis ran on 2026-12-18; the gate on the fork is NONE because there is no new code yet (see EXPERIMENTS.md, Day 2).
- [x] G2 (18 Dec): at least one verified test replays successfully; ten groups measured (see EXPERIMENTS.md, Day 2)
- [ ] G3 (19 Dec): one draft PR checked on its final commit; recovery from clean checkout; real log and report
- [ ] G4 (20 Dec): six consecutive unattended hours with complete log and Gazette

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
- [x] Recovery drill `npm run drill`: three interruption points killed with SIGKILL, restarted; evidence in `evidence/recovery/` (one Windows run recorded; Linux run still open)
- [ ] Recovery drill on Linux
- [x] Drill against the real crew (Triager, Writer, Verifier) instead of the local fixture workflow: 20 of 20 checks, `evidence/recovery/2026-12-17T19-43-18-038Z-crew.json`

## G1 evidence (2026-12-17)
- [x] Target builds and passes its tests (see EXPERIMENTS.md)
- [x] Official PIT baseline on explicit DEFAULTS, two stable runs: `evidence/pit/20261217T140932Z-baseline.json`
- [x] Restricted Writer: four forbidden actions each attempted and denied, tree unchanged
- [x] Recovery drill, first version: three interruption points passed outside the sandbox (`evidence/recovery/2026-12-17T14-18-44-602Z.json`)
- [x] SonarQube feedback loop run once: gate ERROR on d17115f, fixed, gate OK on f406e90
- [x] SonarQube gate on PR 1: head 5e642c9 passed the gate (earlier head d958838 failed, 38 findings)
- [x] Official recovery drill evidence for 5e642c9: `evidence/recovery/2026-12-17T15-42-50-744Z.json` (Windows), `evidence/recovery/2026-12-17T14-50-36-384Z.json` (Linux container)
- [ ] Gate on main

## Event submission
- [ ] Public repository with license, README, setup steps, AI tool disclosures
- [ ] Qualifying six-hour unattended log
- [ ] Recovery demonstration
- [ ] SonarQube Cloud project link; main gate green
- [ ] Video of at most three minutes
- [ ] Sponsor feedback form
- [ ] Submission confirmation recorded

## Post-campaign (2026-12-19)
See `docs/official-campaign.md` for the evidence behind each line. Earlier lines above are history and are not changed.
- [x] Official campaign `gs-official-20261218` ran: crew 7 h 05 min 38 s, 8 h 07 min 30 s with the Gatekeeper phase; 72 distinct kills (57 final-certified + 15 provisional); 31 changes in 19 files
- [x] 16 tests-only draft PRs on our fork (#2 to #17), SonarQube gate OK at each exact head; 0 PRs on upstream Apache
- [x] 23 of 23 final certificates replayed independently (INTEGRITY, REPRODUCED, EXTERNAL all PASS)
- [x] Official example replayed from a fresh public clone: PASS in 67 s (`certificates/official-20261218/wi_8a63dc648dc3f429`)
- [x] Sanitized run log, certificate manifest and corrected Gazette committed under `runs/gs-official-20261218/`
- [x] README, `certificates/README.md`, `docs/official-campaign.md` and `docs/demo-shot-list.md` updated or written
- [ ] 3 blocked classes (`GenericTypeValidator`, `ValidatorResources`, `routines.DomainValidator`): 15 kills stay provisional; post-run revalidation reissued 5 certificates (not published, EXTERNAL unavailable)
- [x] Statement of human non-intervention during the official campaign: [Owner to confirm]. Confirmed by the owner on 2026-12-19, with read-only monitoring disclosed (README, "Attestations")
- [x] No employer materials used: confirmed by the owner on 2026-12-19
- [x] SonarQube gate on graveyard-shift PR #3 (integration PR, contains PR #2): OK at `94b88cb` on 2026-12-19
- [ ] Gate on main: a fresh SonarQube main analysis after an authorized integration (graveyard-shift PR #2 / post-run branch)
- [ ] Video of at most three minutes (shot list written; there is no footage of the Gatekeeper phase)
- [ ] Writer policy guidance matches the enforcement (42 of 86 rejections on the license-header rule, 34 on reflection)
- [ ] Items failing on class names containing `$` (7 items)
