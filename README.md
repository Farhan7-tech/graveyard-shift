# Graveyard Shift

> Your tests passed. The bugs survived.

Graveyard Shift is a crew that improves Java tests overnight on a fork of Apache Commons Validator. It finds code changes (mutants) that PIT shows the existing tests miss, has Tirion write a JUnit test for each, verifies it in isolation, has an independent Auditor model check the expected values, and issues a replayable certificate. Production code is never modified.

## Status

**Day 1 (17 Dec 2026): foundation only.** There are no benchmark, run or campaign results yet. Nothing below marked "planned" exists.

| Stage | Status |
|---|---|
| Scout and Mutator (PIT baseline) | planned |
| Clusterer | planned |
| Triager (Omega) | planned |
| Writer (Tirion) | planned |
| Verifier (Docker) | planned |
| Auditor (Omega) | planned |
| Gatekeeper (draft PRs, Sonar) | planned |
| Certifier and Reporter | planned |
| Environment helpers and secret redaction (`src/env.ts`) | implemented |
| Tirion session evidence recorder (incl. configured and served models) | implemented |
| Durable Omega foundation: SQLite ledger, JSONL log, per-item workflow (select, verify, publish, report), coordinator, CLI | implemented, tested with a local fixture; not yet connected to the real crew |
| Recovery drill (`npm run drill`, three SIGKILL points) | implemented; one Windows run recorded in `evidence/recovery/`; Linux run not yet done |

## Requirements

Node.js >=22.18.0 and npm. Planned: Docker, JDK 21, Maven.

## Setup and commands

```
npm install
npm run typecheck
npm test
npm run test:coverage
npm run build
npm run check
```

Run and inspect a campaign (restart with the same command):

```
npm run cli -- run --campaign <id> --items <name.json> --state <name>
npm run cli -- status --state <name>
```

`--items` and `--state` are names inside one fixed work root, never free paths: the environment variable `GRAVEYARD_WORK_ROOT`, or `.work/` under the current directory (git-ignored). Each segment of a name must match `[A-Za-z0-9][A-Za-z0-9._-]*`, segments are separated by `/`, and `..`, absolute paths, drive letters and links that leave the root are refused. `scripts/pit-baseline.ts` takes `--target` and `--work` the same way. Git is found through `GRAVEYARD_GIT` (absolute path) or a fixed install location (`C:\Program Files\Git\cmd\git.exe`, `/usr/bin/git`, `/usr/local/bin/git`, `/opt/homebrew/bin/git`), never through `PATH`.

Items file: a JSON array of `{ "key": string, "payload": { "verify": { "argv": [...], "timeoutMs": n }, "publish": { "repoPath": string, "commit": string } } }`. State directory: `ledger.sqlite`, `run.jsonl`, `artifacts/`. Each item creates `refs/graveyard/<campaign>/<item id>` in the local repository named by its payload.

Record a Tirion session:

```
npx tsx scripts/record-tirion-session.ts --task <label> --started <ISO UTC> --finished <ISO UTC> --files a,b < result.json
```

## Pull-the-plug test

Both drills start the real coordinator as its own OS process, wait for the real `drill.hold` record in `run.jsonl`, kill that process with SIGKILL, restart it with the same campaign and measure the result from `run.jsonl`, the SQLite ledgers, the cost ledger and Git. Each writes `evidence/recovery/<UTC timestamp>.json` and exits non-zero if any check fails.

- **Coordinator drill** (`npm run drill`, also `scripts/pull-the-plug.sh`): three interruption points on a small fixture campaign without paid work.
- **Crew drill** (`npm run drill:crew`): one real campaign with one real work item, killed three times so paid work happens once: at `baseline:after-effect` (baseline container finished), at `writer:after-effect` (Tirion finished, our ledger not yet updated) and at `certify:before-effect` (verification and audit done, no certificate yet); a fourth start must finish. It checks that the baseline phase ran once with an unchanged report hash, that no model request key was paid twice, that each writer round has one Tirion session (adopted, not repeated, after the kill), that completed verifier phases did not run again, that the charged cost equals the sum of the unique calls, that there is one certificate, one branch ref and one commit, that the target clone is clean, that a final disposition was reached and that no `gs-verify-` container is left running. If the item ends held or rejected, the recovery checks still apply and no certificate is expected. It writes `evidence/recovery/<UTC timestamp>-crew.json` and refuses a non-empty `--state`.

```
npm run drill
npm run drill:crew -- --state <name> --target <name> --limit-usd <n> [--class <SimpleName>]... [--cluster <id>]
```

`--state` and `--target` are names inside the work root (see above). The crew drill spends real money and needs Docker, the verifier image and Tirion.

## Example certificate

One Proof-of-Kill certificate is committed under `certificates/`. `certificates/README.md` explains what it is and how to verify it from a fresh clone.

## Security boundaries

- Tirion child processes run without `ANTHROPIC_BASE_URL` (`tirionChildEnv`).
- Logs and evidence pass through `redactSecrets`.
- Planned: Writer, test runner and Gatekeeper are separate privilege boundaries; generated code never runs with credentials or Docker socket access.
- Draft PRs go only to our own fork; no upstream PRs, force pushes or auto-merges.

## Evidence locations

- `evidence/tirion-sessions.jsonl`: Tirion development sessions
- `evidence/recovery/`: recovery drill results
- `runs/<campaign>/`: planned run logs
- `CHECKLIST.md`, `DECISIONS.md`, `EXPERIMENTS.md`, `BLOCKERS.md`

## Credits

[PIT](https://pitest.org/) mutation testing; [Meta ACH](https://engineering.fb.com/2025/02/05/security/revolutionizing-software-testing-llm-powered-bug-catchers-meta-ach/) for LLM-powered bug catchers; Apache Commons Validator as the target.

## AI tools disclosure

- **Tirion** is the primary coding tool and writes the application code, tests, configuration, scripts and documentation.
- **Omega** is the agent runtime.
- **Claude Code** is used for coordination: architecture, planning, delegating to Tirion, infrastructure setup, review and independent verification.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
