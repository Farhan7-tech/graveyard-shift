<h1>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/graveyard-shift.svg#still">
    <img width="100%" src="docs/assets/graveyard-shift.svg" alt="Graveyard Shift — Overnight mutation testing for Java">
  </picture>
</h1>

**[Morning report](docs/morning-report.md) · [Replay a certificate](#verify-a-certificate) · [Recovery drill](#recovery-drills) · [Windows verification](docs/windows-verification.md)**

**Graveyard Shift finds gaps in passing Java tests.** Overnight, an Omega crew checks Apache Commons Validator, asks Tirion to write JUnit tests and opens draft pull requests on our fork. Production code stays untouched.

## Two tests caught seven more faults

PIT introduced 13 deliberate faults in `ISINValidator`. The original tests caught **5 of 13**. With two new tests, the suite caught **12 of 13**. One fault still slipped through.

The difference came down to two letters. With country checking enabled, the validator should reject the unknown `AB` prefix even with a valid check digit. It should accept `AA`, a special case. The new tests check both.

[Read the two tests](certificates/official-20261218/wi_8a63dc648dc3f429/artifacts/candidate-test.java) · [Inspect fork PR #8](https://github.com/Farhan7-tech/commons-validator/pull/8) · [Open the public certificate](certificates/official-20261218/wi_8a63dc648dc3f429/)

## Across the library

On December 18, the crew ran for **7 h 05 min 38 s**. With Gatekeeper review, the [full campaign](docs/official-campaign.md) took **8 h 07 min 30 s**.

| Result | Evidence |
| --- | --- |
| **72** additional mutations caught | **57 final** with SonarQube approval at the exact commit · **15 provisional** |
| **16** [draft pull requests](https://github.com/Farhan7-tech/commons-validator/pulls) | 31 accepted changes in 19 test files on our fork |
| **23 of 23** final certificates replayed | [Manifest](runs/gs-official-20261218/certificates.manifest.json) · One complete official example is public |
| **$48.01** campaign cost | [Run log](runs/gs-official-20261218/run.sanitized.jsonl) · Tirion estimates plus provider-reported costs |

[Read the corrected Gazette](runs/gs-official-20261218/gazette-corrected/gazette.md) for all 21 actions, including the three classes Gatekeeper blocked.

## Pull the plug

Run the free coordinator drill in a writable checkout with Git, Node.js 22.18+ and npm.

```sh
npm ci
npm run drill
```

The drill interrupts the coordinator at three points and checks what happens after each restart. [Native Windows passed all 56 checks](docs/windows-verification.md#free-coordinator-drill). The drill uses local fixtures and writes a [recovery report](evidence/recovery/). See [setup and fallback instructions](#recovery-drills).

## Pipeline and status

1. **Find a gap.** [PIT](src/pit/) changes the target code in isolation. The [planner](src/pipeline/plan.ts) groups undetected changes by method.
2. **Write a test.** The [Triager](src/agents/triager.ts) checks the documented behavior. The [Tirion Writer](src/writer/tirion-writer.ts) turns it into a JUnit test.
3. **Check the claim.** The [Docker verifier](src/verify/) runs the suite and PIT. A different model [audits the assertions](src/agents/auditor.ts) against the documentation.
4. **Prepare a review.** [Gatekeeper](src/gatekeeper/) opens drafts on our fork and checks SonarQube at the exact commit. The [Certifier](src/certificate/) packages the evidence for replay. The [Gazette](src/gazette/) collects the results for morning review.

The coordinator tracks work in SQLite and records events in JSONL. It uses leases, checkpoints and budget reservations to resume interrupted work. Gatekeeper can retry publication or revalidate a blocked class locally without publishing.

[Project brief](Graveyard_Shift_Master_Plan_v3.md) · [Operations](docs/operations.md) · [Security boundaries](#security-boundaries) · [AI tools](#ai-tools-disclosure)

## Results

See [experiments](EXPERIMENTS.md) and [supporting evidence](evidence/) for earlier measurements.

### Official campaign

Campaign `gs-official-20261218` ran on December 18, 2026 against our fork `Farhan7-tech/commons-validator` at `75d197070fe8e640b02518065ca4d2ee997df575`.

- **Budget.** The crew stopped when it could no longer fund another item plus its finishing reserve. The ledger shows $48.01 against a $51.50 cap. The Writer costs are Tirion estimates. The other amounts came from providers.
- **Publication.** Fork drafts #2 through #17 passed SonarQube at their exact commits. No pull request went to upstream Apache.
- **Blocked classes.** Gatekeeper omitted unchanged surviving mutations from a recheck. It could not reissue certificates for `GenericTypeValidator`, `ValidatorResources` and `routines.DomainValidator`. After the fix, local revalidation reissued five certificates covering nine kills and retained three covering six. All 15 kills remain provisional pending publication and SonarQube approval at the final commits.
- **Replay.** All 23 final certificates passed INTEGRITY, REPRODUCED and EXTERNAL in the independent post-run replay. The [campaign report](docs/official-campaign.md) includes the original figures, corrections and individual results.

### Official ISIN example

Fork PR #8, certificate `b79094ba...`, class `routines.ISINValidator`: 13 mutations. Before: 5 killed, 8 survived (38.46%). After: 12 killed, 1 survived (92.31%), +53.85 points. 7 mutations are newly killed by the generated test (3 claimed and 4 additional). The generated test class adds two JUnit tests. One mutation still survives. This is separate from rehearsal PR #1 (6 kills, 5/13 to 11/13, 84.62%) and from any library-wide figure. Both PRs touch the same test path: never merge both.

### Reproducibility boundary

One complete official certificate is public ([`certificates/official-20261218/wi_8a63dc648dc3f429/`](certificates/official-20261218/wi_8a63dc648dc3f429/)). The [certificate manifest](runs/gs-official-20261218/certificates.manifest.json) lists 39 records. Eight were superseded, leaving 23 final and 8 provisional certificates. The remaining official certificates are held privately. Prerequisites: Git, Node.js 22.18 or newer, `npm ci`, Docker, and network access for the clone and the image build. The measurements below used different cache states.

- **Cached replay:** 67 s from a fresh public clone, with the recorded verifier image already present. Measured.
- **Uncached rebuild on an existing daemon:** `docker build --no-cache` of the verifier build context took 98 s on a host that already had Docker and the pinned base image layer. The rebuilt image has the same 3,801 files as the recorded one; 936 differ, all Maven resolver bookkeeping with download timestamps. The certificate replay was not run against the rebuilt image.
- **Fresh Windows checkout, 20 December 2026.** The full [ISIN replay](docs/windows-verification.md) passed in **6m 57.86s**, including a **4m 19s** rebuild from the archived files. The recorded image and matching verifier tag were missing. The pinned Maven base was present and two build steps used cached layers.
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

Start with Git, Node.js 22.18 or newer and npm. Run `npm ci` in a writable checkout.

| Task | Additional requirements |
| --- | --- |
| [Free recovery drill](#recovery-drills) | Local child processes and temporary files |
| [Public certificate replay](#verify-a-certificate) | Docker and network access. JDK 21 and Maven run inside the image. No model or API key is needed. |
| Full test suite | Claude CLI available to the provider test |
| Paid campaign | Docker, Tirion CLI, an Anthropic API key and a spending limit. The Triager and Auditor use Claude CLI unless `GRAVEYARD_MODEL_PROVIDER=anthropic-api` is set. |

The complete `npm test` suite and `npm run check` need a discoverable **Claude CLI**. A provider test resolves the executable even with a simulated runner. Install it in a [supported location](src/agents/claude-cli-provider.ts) or set `GRAVEYARD_CLAUDE` to its absolute executable path. The coordinator drill and certificate replay work without it.

## Setup and commands

```
npm ci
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

### Recovery drills

For the **free coordinator drill**, use Node.js 22.18+, npm and Git. Run `npm ci` in a writable checkout. Allow temporary files and local child process creation and termination. If Git is outside the fixed install locations, set `GRAVEYARD_GIT` to its absolute executable path. The drill uses local fixtures and needs no Docker, model CLI, key or paid call.

On 20 December 2026, `npm run drill` passed **3 scenarios and 56/56 assertions** on [native Windows](docs/windows-verification.md). If the `tsx` launcher cannot open its IPC pipe, run the same script through Node instead. Choose one command.

```sh
npm run drill
```

Fallback for an IPC error

```sh
node --import tsx scripts/pull-the-plug.ts
```

The separate **paid crew drill** uses the real agents.

```
npm run drill:crew -- --state <name> --target <name> --limit-usd <n>   # real crew, spends money
```

Each writes `evidence/recovery/<UTC timestamp>.json` and exits non-zero if a check fails.

The foundation CLI runs a plain item file through the durable coordinator without the crew (`npm run cli -- run --campaign <id> --items <name.json> --state <name>`, `npm run cli -- status --state <name>`).

## Verify a certificate

The official example is the certificate for `routines.ISINValidator#checkCode` (fork PR #8; 3 claimed and 4 additional kills). From a fresh clone:

```
npm ci
node --import tsx scripts/verify-certificate.ts official-20261218/wi_8a63dc648dc3f429 --expect-id b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4
```

Prerequisites: Git, Node.js 22.18 or newer, `npm ci` (or `npm install`), Docker, and network access for the clone and the image build. No credentials and no model are needed. The verifier image is built once from the archived Dockerfile. For reference, building the campaign's verifier image took 111 s on a 4 vCPU host, and an uncached rebuild on an existing daemon took 98 s (see "Reproducibility boundary"). A build on a fresh machine is unverified. The 67 s replay used a cached image. See [Reproducibility boundary](#reproducibility-boundary) for the separate Windows measurement. On Windows, keep `GRAVEYARD_WORK_ROOT` outside AppData and avoid commas in its path.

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

The [campaign report](docs/official-campaign.md) predates integration. PR #3 subsequently merged into main at `818fa695`, which passed the [SonarQube Cloud main gate](https://sonarcloud.io/summary/overall?id=Farhan7-tech_graveyard-shift&branch=main) as captured on 19 December 2026.

## AI tools disclosure

**Development.** Tirion was the primary author of the code, tests, configuration, scripts and documentation. See the [session record](evidence/tirion-sessions.jsonl). Claude Code coordinated architecture, planning, delegation, review, independent verification and infrastructure operations. On 19 December 2026, Claude Code directly edited the final release documentation (owner attestations, SonarQube status, replay chronology, cost and recording snapshots in `README.md`, `docs/official-campaign.md`, `docs/demo-shot-list.md`, `CHECKLIST.md`, `DECISIONS.md` and `BLOCKERS.md`) at the owner's direction, during a development and budget freeze, without a Tirion session.

**Campaign runtime.** Omega ran the durable workflow, Triager and Auditor and supervised the Tirion Writer, which generated JUnit tests. The Triager and Auditor used Claude models. The Auditor used a different model from the Writer and supplied a labelled model judgement.

**Supervision and independent checks.** OpenAI Codex observed the official campaign read-only and reported status. Claude Code captured status and streamed the log for recording. Neither directed the crew during the run. Afterward, ChatGPT assisted with independent cloud verification. Codex ran the separate Windows replay and recovery drill, reviewed the public repository and prepared the documentation proposal, including the README design and animated illustration. With the owner’s approval, Codex applied the seven-file release update directly, including the documentation, SVG and `.gitignore`. No Tirion session was used for this update.

**Demonstration.** Codex assisted with evidence selection and review of the demo. ElevenLabs generated narration for the review cut. These production activities took place outside the campaign.

## Credits

[PIT](https://pitest.org/) mutation testing; [Meta ACH](https://engineering.fb.com/2025/02/05/security/revolutionizing-software-testing-llm-powered-bug-catchers-meta-ach/) for LLM-powered bug catchers; Apache Commons Validator as the target.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
