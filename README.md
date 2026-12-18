# Graveyard Shift

Graveyard Shift is a crew that improves Java tests overnight, on a fork of Apache Commons Validator. PIT finds code changes (mutants) that the existing tests do not detect. For each cluster of such mutants Tirion writes a JUnit test, a Docker verifier checks it in isolation, an independent Auditor model checks its expected values against the documentation, and a replayable certificate records the evidence. Production code is never modified: a result is a tests-only diff.

`Graveyard_Shift_Master_Plan_v3.md` is the authoritative brief.

## Pipeline and status

| Stage | What it does | Status in this checkout |
|---|---|---|
| Scout (PIT baseline) | Runs the target's tests and PIT in the verifier image; `src/pit/`, `scripts/pit-baseline.ts` | implemented |
| Clusterer | Groups surviving and uncovered mutants by method (`src/pit/baseline.ts`, `src/pipeline/plan.ts`) | implemented |
| Omega Triager | Reads the evidence and decides whether a documented contract supports a test (`src/agents/triager.ts`) | implemented |
| Tirion Writer | Writes the test through the Tirion CLI (`src/writer/tirion-writer.ts`) | implemented |
| Docker Verifier | Runs the new test, the suite and PIT in a locked-down container (`src/verify/`) | implemented |
| Independent Auditor | A different model checks each assertion against quoted sources (`src/agents/auditor.ts`) | implemented |
| Gatekeeper | Draft PRs on our fork and SonarQube results | not in this checkout; the Gazette reads its summary (`gatekeeper/summary.json`) when it exists and otherwise says "not run" |
| Certifier | Builds and replays Proof-of-Kill certificates (`src/certificate/`) | implemented |
| Gazette | Morning report as one HTML page plus Markdown (`src/gazette/`, `scripts/gazette.ts`) | implemented |

Around the pipeline: a durable coordinator (SQLite ledger, JSONL run log, lease, checkpoints), a cost ledger with reservations, secret redaction (`src/env.ts`), and a Tirion session recorder.

## Results

Measured results are not restated here, so they cannot go stale. See `EXPERIMENTS.md` and the files under `evidence/` (`evidence/benchmarks/`, `evidence/pit/`, `evidence/recovery/`, `evidence/tirion-sessions.jsonl`, `evidence/verifier-image.json`). Run logs of campaigns are kept with their state folders; the Gazette summarises one campaign from its own ledgers.

## Requirements

- Node.js 22.18 or newer and npm.
- Docker. JDK 21 and Maven are used only inside the verifier image.
- The Tirion CLI (the Writer) and the Claude CLI (the Triager and the Auditor, unless `GRAVEYARD_MODEL_PROVIDER=anthropic-api` is set).
- An Anthropic API key and a spending limit for real campaigns. Replaying a certificate needs neither a model nor a key.

## Setup and commands

```
npm install
npm run typecheck
npm test
npm run check          # typecheck and tests
npm run build
```

Names (`--state`, `--target`, `--baseline`, ...) are names inside one work root, never free paths: the environment variable `GRAVEYARD_WORK_ROOT`, or `.work/` under the current directory (git-ignored). Each segment must match `[A-Za-z0-9][A-Za-z0-9._-]*`, segments are separated by `/`, and `..`, absolute paths, drive letters and links that leave the root are refused. Git is found through `GRAVEYARD_GIT` or a fixed install location, never through `PATH`.

Prepare the inputs (see `docs/operations.md` for the full VPS procedure):

```
npx tsx scripts/fetch-sources.ts                          # pin the public reference texts (network)
npx tsx scripts/build-verifier-image.ts --target <name>   # build the verifier image from the target clone
npx tsx scripts/pit-baseline.ts --target <name> --work <name> --runs 2
```

Run, inspect and report a campaign (starting again with the same arguments resumes it):

```
npm run crew -- run --campaign <id> --state <name> --target <name> --baseline <name|fresh> --limit-usd <n>
npm run crew -- status --state <name>
npm run crew -- report --state <name>
npm run gazette -- --state <name> [--feature <certificate id>] [--baseline <name>] [--out <name>]
```

`crew run` spends real money. Its worst-case cost per item is reserved before each paid call and the campaign stops taking new items when the remaining budget cannot cover one. `npm run gazette` writes `gazette.html` and `gazette.md` into the state folder (or `--out`), from the state's ledgers, `run.jsonl`, certificates and optional Gatekeeper summary only, atomically and from scratch each time.

Recovery drills (SIGKILL at fixed points, then restart and measure):

```
npm run drill                                  # coordinator drill, no paid work (also scripts/pull-the-plug.sh)
npm run drill:crew -- --state <name> --target <name> --limit-usd <n>   # real crew, spends money
```

Each writes `evidence/recovery/<UTC timestamp>.json` and exits non-zero if a check fails.

The foundation CLI runs a plain item file through the durable coordinator without the crew (`npm run cli -- run --campaign <id> --items <name.json> --state <name>`, `npm run cli -- status --state <name>`).

## Verify the example certificate

`certificates/` holds one Proof-of-Kill certificate. From a fresh clone:

```
npm install
npx tsx scripts/verify-certificate.ts wi_fa0fea1429ca1d78 --integrity-only
```

This prints INTEGRITY (hashes and archived evidence). Without `--integrity-only` it also prints REPRODUCED (rebuild and rerun in Docker, needs the verifier image) and EXTERNAL (the recorded SonarQube result), each separately; a hash match alone never counts as reproduced. See `certificates/README.md`, including why it says PROVISIONAL.

## Security boundaries

- Tirion child processes run without `ANTHROPIC_BASE_URL` (`tirionChildEnv`).
- Logs, the Gazette and evidence pass through `redactSecrets`; every value from model or source text is escaped in the Gazette.
- Generated code runs only in the verifier container: no network, read-only root, dropped capabilities, resource limits, no Docker socket.
- Draft PRs go only to our own fork; no upstream PRs, force pushes or auto-merges.

## Evidence locations

- `evidence/tirion-sessions.jsonl`: Tirion development sessions
- `evidence/recovery/`: recovery drill results
- `evidence/benchmarks/`, `evidence/pit/`: measurements
- `certificates/`: the example certificate
- `CHECKLIST.md`, `DECISIONS.md`, `EXPERIMENTS.md`, `BLOCKERS.md`

## AI tools disclosure

- **Tirion** wrote the code, tests, configuration, scripts and documentation of this repository; its sessions are recorded in `evidence/tirion-sessions.jsonl`. Tirion is also the Writer agent at run time.
- **Omega** (`@future-agi` packages) is the agent runtime: the crew's agents and durable workflow run on it.
- **Claude Code** coordinated the work: architecture, planning, delegating to Tirion, review, independent verification and infrastructure operations.
- The **Triager** and the **Auditor** use Claude models, and the Auditor must be a different model from the Writer. The Auditor's judgement is a model's opinion and is labelled so in every certificate.

## Credits

[PIT](https://pitest.org/) mutation testing; [Meta ACH](https://engineering.fb.com/2025/02/05/security/revolutionizing-software-testing-llm-powered-bug-catchers-meta-ach/) for LLM-powered bug catchers; Apache Commons Validator as the target.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
