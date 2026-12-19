# Graveyard Shift

**Results of the official campaign `gs-official-20261218`** (campaign ledger; Writer amounts are Tirion's local estimates, the others provider-reported; none is an invoice):

- 31 accepted changes in 19 test files.
- 72 verified kills; 57 of them have exact-head SonarQube approval. The other 15 are provisional.
- 16 tests-only draft PRs on our fork: [fork pull requests](https://github.com/Farhan7-tech/commons-validator/pulls).
- Crew time 7 h 05 min 38 s.
- 23 of 23 final certificates replayed (INTEGRITY, REPRODUCED and EXTERNAL all PASS).
- Campaign ledger cost $48.01 (estimate and provider-reported basis).

Links: [full report](docs/official-campaign.md), [corrected Gazette](runs/gs-official-20261218/gazette-corrected/gazette.md), [certificate manifest](runs/gs-official-20261218/certificates.manifest.json), [sanitized run log](runs/gs-official-20261218/run.sanitized.jsonl), [public ISIN certificate](certificates/official-20261218/wi_8a63dc648dc3f429/), [fork pull requests](https://github.com/Farhan7-tech/commons-validator/pulls).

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
| Gatekeeper | Draft PRs on our fork only, SonarQube checked at the exact head, one correction round, certificates reissued as final (`src/gatekeeper/`, `scripts/gatekeeper.ts`) | implemented: publication is retryable, per-class files use full class names as keys, and the guarded `--revalidate-class` re-verifies a blocked class without publishing; the Gazette reads its summary (`gatekeeper/summary.json`) and otherwise says "not run" |
| Certifier | Builds and replays Proof-of-Kill certificates (`src/certificate/`) | implemented |
| Gazette | Morning report as one HTML page plus Markdown (`src/gazette/`, `scripts/gazette.ts`) | implemented |

Around the pipeline: a durable coordinator (SQLite ledger, JSONL run log, lease, checkpoints), a cost ledger with reservations, secret redaction (`src/env.ts`), and a Tirion session recorder.

## Results

Smaller measurements are not restated here, so they cannot go stale. See `EXPERIMENTS.md` and the files under `evidence/` (`evidence/benchmarks/`, `evidence/pit/`, `evidence/recovery/`, `evidence/tirion-sessions.jsonl`, `evidence/verifier-image.json`). Run logs of campaigns are kept with their state folders; the Gazette summarises one campaign from its own ledgers.

### Official campaign

Campaign `gs-official-20261218` ran on 2026-12-18 against our fork `Farhan7-tech/commons-validator` (base commit `75d197070fe8e640b02518065ca4d2ee997df575`). Measured results:

- **Time:** the crew ran 7 h 05 min 38 s. With the Gatekeeper phase the whole campaign took 8 h 07 min 30 s. The crew stopped because the remaining budget could not cover one more item plus the finishing reserve.
- **Kills:** 72 distinct mutations newly killed by accepted tests: 57 are covered by final certificates and 15 only by provisional ones.
- **Changes:** 31 accepted changes in 19 test files.
- **Draft PRs:** 16 tests-only draft PRs on our fork (#2 to #17). All 16 have SonarQube gate OK at their exact heads. No PR was opened against upstream Apache.
- **Blocked classes:** 3 classes were blocked at the Gatekeeper's certificate reissue: `GenericTypeValidator`, `ValidatorResources` and `routines.DomainValidator`. The recheck verified only killed mutations, so an unchanged survivor of an item's original cluster had no outcome, and the certificate check refused. This is fixed in the code after the campaign. Their 15 kills stay provisional. After the post-run revalidation (not part of the campaign), five certificates covering 9 kills were reissued at the final class heads and three certificates covering 6 kills were retained. All 15 remain provisional pending external publication and exact-head SonarQube approval.
- **Cost:** campaign ledger cost $48.01 of a $51.50 limit (Writer amounts are Tirion's local estimates, the others are provider-reported; not an invoice).
- **Replay:** 23 of 23 final certificates were replayed independently after the campaign: INTEGRITY, REPRODUCED and EXTERNAL all PASS.

Details, the original and the corrected results, the per-certificate table and the limits of these claims are in `docs/official-campaign.md`. The campaign's sanitized run log, the certificate manifest and the corrected Gazette are in `runs/gs-official-20261218/`.

### Official ISIN example

Fork PR #8, certificate `b79094ba...`, class `routines.ISINValidator`: 13 mutations. Before: 5 killed, 8 survived (38.46%). After: 12 killed, 1 survived (92.31%), +53.85 points. 7 mutations are newly killed by the generated test (3 claimed and 4 additional). The generated test class adds two JUnit tests. One mutation still survives. This is separate from rehearsal PR #1 (6 kills, 5/13 to 11/13, 84.62%) and from any library-wide figure. Both PRs touch the same test path: never merge both.

### Reproducibility boundary

One complete official certificate is public ([`certificates/official-20261218/wi_8a63dc648dc3f429/`](certificates/official-20261218/wi_8a63dc648dc3f429/)). The other certificates are identified in the [certificate manifest](runs/gs-official-20261218/certificates.manifest.json) (id, class, method, hash) and are held privately. Prerequisites: Git, Node.js 22.18 or newer, `npm ci`, Docker, and network access for the clone and the image build. Three results must be kept apart:

- **Cached replay:** 67 s from a fresh public clone, with the recorded verifier image already present. Measured.
- **Uncached rebuild on an existing daemon:** `docker build --no-cache` of the verifier build context took 98 s on a host that already had Docker and the pinned base image layer. The rebuilt image has the same 3,801 files as the recorded one; 936 differ, all Maven resolver bookkeeping with download timestamps. The certificate replay was not run against the rebuilt image.
- **Fresh-machine build:** a build from nothing on a new machine is unverified.

### Commit dates

Generated commits carry the base commit's date (2026-12-16) by design, so that identical content gives an identical SHA (crash recovery and replay). They were created on 2026-12-18. The real times are in the run log, the PR creation records and the SonarQube analyses. Do not use a generated commit's date as proof of when it was made.

### Separate exercises

Three things are not part of the official campaign and are kept apart in the evidence: the autonomous recovery drill (`evidence/recovery/`), the developer-assisted recoveries during the rehearsal (`evidence/rehearsal-recovery/`), and the post-run revalidation of the three blocked classes (provisional; nothing was published).

### Attestations

The owner confirmed these on 2026-12-19:

- **Human non-intervention.** The owner did not intervene in the official autonomous campaign `gs-official-20261218`. It was observed while it ran: the Codex supervisor watched it in read-only mode and gave status updates, the operator (Claude Code) took read-only status snapshots and streamed the run log to the screen recorder, and the owner asked for status. None of this directed engineering decisions or changed the campaign's execution. Post-run repairs, verification and the separate recovery drills are not part of the campaign.
- **No employer materials.** No employer-owned source code, proprietary data, credentials, confidential information or other employer materials were used in this project.
- **Historical author e-mail.** Earlier commits carry the owner's personal e-mail address in their author metadata; the owner accepts this and Git history is not rewritten. Commits from `2eadf23` on use the GitHub noreply address.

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

## Verify a certificate

The official example is the certificate for `routines.ISINValidator#checkCode` (fork PR #8; 3 claimed and 4 additional kills). From a fresh clone:

```
npm install
npx tsx scripts/verify-certificate.ts official-20261218/wi_8a63dc648dc3f429 --expect-id b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4
```

Prerequisites: Git, Node.js 22.18 or newer, `npm ci` (or `npm install`), Docker, and network access for the clone and the image build. No credentials and no model are needed. The verifier image is built once from the archived Dockerfile. For reference, building the campaign's verifier image took 111 s on a 4 vCPU host, and an uncached rebuild on an existing daemon took 98 s (see "Reproducibility boundary"). A build on a fresh machine is unverified. The replay itself takes about 1 to 2 minutes (67 s measured from a fresh public clone, with the image already present).

The command prints INTEGRITY (hashes and archived evidence), REPRODUCED (rebuild and rerun in Docker) and EXTERNAL (the SonarQube result recorded at publication), each separately; a hash match alone never counts as reproduced. `--expect-id` fails the check if the certificate has another id. The measured result from the fresh clone was PASS for all three. See `certificates/README.md`.

Historical: the Day 2 example is `certificates/wi_fa0fea1429ca1d78` (campaign `day2-isin`). It is PROVISIONAL (no SonarQube result for its final commit):

```
npx tsx scripts/verify-certificate.ts wi_fa0fea1429ca1d78 --integrity-only
```

## Security boundaries

- Tirion child processes run without `ANTHROPIC_BASE_URL` (`tirionChildEnv`).
- Logs, the Gazette and evidence pass through `redactSecrets`; every value from model or source text is escaped in the Gazette.
- Generated code runs only in the verifier container: no network, read-only root, dropped capabilities, resource limits, no Docker socket.
- Draft PRs go only to our own fork; no upstream PRs, force pushes or auto-merges.

## Evidence locations

- [`evidence/tirion-sessions.jsonl`](evidence/tirion-sessions.jsonl): Tirion development sessions
- [`evidence/recovery/`](evidence/recovery/): recovery drill results
- [`evidence/benchmarks/`](evidence/benchmarks/), [`evidence/pit/`](evidence/pit/): measurements
- [`runs/gs-official-20261218/`](runs/gs-official-20261218/): the official campaign's sanitized run log, certificate manifest and corrected Gazette
- [`evidence/rehearsal-recovery/`](evidence/rehearsal-recovery/): developer-assisted rehearsal recoveries (separate from the official campaign); [`PROVENANCE.md`](evidence/rehearsal-recovery/2026-12-18-baseline-archive/PROVENANCE.md) describes the two derived files
- [`certificates/`](certificates/): the official example certificate and the historical Day 2 certificate
- [`docs/official-campaign.md`](docs/official-campaign.md), [`docs/demo-shot-list.md`](docs/demo-shot-list.md)
- [`CHECKLIST.md`](CHECKLIST.md), [`DECISIONS.md`](DECISIONS.md), [`EXPERIMENTS.md`](EXPERIMENTS.md), [`BLOCKERS.md`](BLOCKERS.md)

## AI tools disclosure

- **Tirion** wrote the code, tests, configuration, scripts and documentation of this repository; its sessions are recorded in `evidence/tirion-sessions.jsonl`. Tirion is also the Writer agent at run time.
- **Omega** (`@future-agi` packages) is the agent runtime: the crew's agents and durable workflow run on it.
- **Claude Code** coordinated the work: architecture, planning, delegating to Tirion, review, independent verification and infrastructure operations. One exception: the final release documentation corrections of 2026-12-19 (owner attestations, SonarQube status, replay chronology, cost and recording snapshots in `README.md`, `docs/official-campaign.md`, `docs/demo-shot-list.md`, `CHECKLIST.md`, `DECISIONS.md` and `BLOCKERS.md`) were edited directly by Claude Code at the owner's direction, during a development and budget freeze, without a Tirion session.
- **Codex** (OpenAI) acted as a read-only independent supervisor and auditor during and after the official campaign. It changed no code, state or services.
- The **Triager** and the **Auditor** use Claude models, and the Auditor must be a different model from the Writer. The Auditor's judgement is a model's opinion and is labelled so in every certificate.

## Credits

[PIT](https://pitest.org/) mutation testing; [Meta ACH](https://engineering.fb.com/2025/02/05/security/revolutionizing-software-testing-llm-powered-bug-catchers-meta-ach/) for LLM-powered bug catchers; Apache Commons Validator as the target.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
