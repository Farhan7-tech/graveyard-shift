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

Recovery drill (also `scripts/pull-the-plug.sh`): starts the real coordinator as its own process for three interruption points, kills it with SIGKILL, restarts it and writes `evidence/recovery/<UTC timestamp>.json`. It exits non-zero if any check fails.

```
npm run drill
```

Record a Tirion session:

```
npx tsx scripts/record-tirion-session.ts --task <label> --started <ISO UTC> --finished <ISO UTC> --files a,b < result.json
```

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
