# Checklist

Only items that exist today are ticked.

## P0 milestones
- [ ] G1 (17 Dec): target builds; stable mutation keys over two baseline runs; restricted Tirion edit; Omega resumes across three interruption points; gate results or blocker recorded. All parts are evidenced (2026-12-17; the gate on main is OK at 0a7e78b) except the SonarQube analysis of the target fork, which waits for the owner's approval to create a second public SonarQube project (see BLOCKERS.md).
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
