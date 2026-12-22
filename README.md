<h1>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/graveyard-shift.svg#still">
    <img width="100%" src="docs/assets/graveyard-shift.svg" alt="Graveyard Shift — Overnight mutation testing for Java">
  </picture>
</h1>

**[Run the recovery drill](#pull-the-plug) · [Replay a certificate](#verify-a-certificate) · [Morning report](docs/morning-report.md) · [SonarQube](https://sonarcloud.io/summary/overall?id=Farhan7-tech_graveyard-shift&branch=main)**

Graveyard Shift finds gaps in passing Java tests. Overnight, **Omega** coordinates the work, **Tirion** writes JUnit tests and **SonarQube** checks the changes. Maintainers wake up to draft pull requests on a fork, with evidence for each result. Production code stays untouched.

## Judge’s guide

1. **Build.** [Tirion’s Gatekeeper session](evidence/tirion-sessions.jsonl#L38) and the [publisher tests](tests/gatekeeper/publisher.test.ts) show the development work.
2. **Overnight.** Follow Scout → Triager → Writer → Verifier → Auditor in the [Omega timeline](runs/gs-official-20261218/gazette-corrected/gazette.md#agent-timeline). Open the [sanitized log](runs/gs-official-20261218/run.sanitized.jsonl) with **Raw** for timestamps.
3. **Recovery.** The official run had zero crashes. A [separate crew drill](evidence/recovery/2026-12-17T19-43-18-038Z-crew.json) killed the coordinator three times and resumed saved work. [Try the free drill](#pull-the-plug).
4. **Review.** See [the SonarQube finding and fix](docs/official-campaign.md#sonarqube-correction-example-issnvalidator-fork-pr-9) on [ISSN draft #9](https://github.com/Farhan7-tech/commons-validator/pull/9). The [corrected Gazette](runs/gs-official-20261218/gazette-corrected/gazette.md#full-action-list) lists 16 drafts and three blocked classes. **57 mutations have final certificates. Another 15 remain provisional.**
5. **Verify.** [Inspect the public ISIN certificate](certificates/official-20261218/wi_8a63dc648dc3f429/certificate.md) and [replay it locally](#verify-a-certificate). The [midnight schedule and optional Discord delivery](docs/operations.md#midnight-start-and-morning-delivery) are post-run additions.

## Two tests raised fault detection from 5/13 to 12/13

[PIT](https://pitest.org/) introduced 13 small changes to `ISINValidator` in Apache Commons Validator. The existing tests caught five. Two new tests caught seven more. **One change still slips through.**

The difference came down to two letters. Both examples have valid check digits. With country checks on, the validator must reject the unknown prefix `AB` and accept the special case `AA`. The new tests check both.

[Read the tests](certificates/official-20261218/wi_8a63dc648dc3f429/artifacts/candidate-test.java) · [Review fork PR #8](https://github.com/Farhan7-tech/commons-validator/pull/8) · [Inspect the evidence](certificates/official-20261218/wi_8a63dc648dc3f429/)

## Pull the plug

With Git, Node.js 22.18+ and npm, run the free drill in a writable directory. It uses local fixtures and needs no Docker, model or API key.

```sh
git clone https://github.com/Farhan7-tech/graveyard-shift.git
cd graveyard-shift
npm ci
npm run drill
```

The drill stops and restarts the coordinator at three points. After each restart, only the interrupted step should repeat. Each item must finish with exactly one Git ref.

| Interruption | [Windows checks](docs/windows-verification.md#free-coordinator-drill) |
| --- | ---: |
| Just after a checkpoint | 19/19 |
| During verification | 18/18 |
| After creating the Git ref, before saving its checkpoint | 19/19 |

Look for **Drill PASSED** and a new JSON report in [evidence/recovery](evidence/recovery/). The official campaign ran without a crash. These interruptions belong to a separate exercise.

<details>
<summary>Troubleshoot the drill</summary>

Allow local child processes and temporary files. If Git is outside the supported locations, set `GRAVEYARD_GIT` to its absolute executable path. If the `tsx` launcher cannot open its IPC pipe, run the same script directly.

```sh
node --import tsx scripts/pull-the-plug.ts
```

</details>

## Verify a certificate

Use the clone and install steps above. Full replay needs Git access to the public Commons Validator fork, a running Linux Docker engine and, on cache misses, access to the base image registry and Maven repositories. The archived build uses Java 21, Maven 3.9.10, PIT 1.31.0 and the PIT JUnit 5 plugin 1.2.3. No model credentials, Tirion or local Java installation are needed. On Windows, keep `GRAVEYARD_WORK_ROOT` outside AppData and avoid commas in the path.

```sh
node --import tsx scripts/verify-certificate.ts official-20261218/wi_8a63dc648dc3f429 --expect-id b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4
```

| Check | What a pass establishes |
| --- | --- |
| INTEGRITY | The certificate matches the expected ID and the 14 archived artifacts match their hashes. |
| REPRODUCED | Docker rebuilt the candidate and reran the tests and mutation checks. |
| EXTERNAL | The archived SonarQube result matches the candidate commit. Replay makes no live SonarQube query. |

Append `--integrity-only` for a quick check without Docker. It skips reproduction, so the verifier labels the result provisional.

The [Windows replay](docs/windows-verification.md) took **6m 58s** including an image rebuild. Docker reused the Maven base and two cached steps. A completely empty cache remains untested.

## What happened overnight

On 18 December 2026 the crew ran unattended for **7h 05m 38s**. Gatekeeper then reviewed the changes, bringing the [full campaign](docs/official-campaign.md#timeline-utc-2026-12-18) to **8h 07m 30s**.

| Across the tested classes | Outcome |
| --- | --- |
| 72 newly caught mutations | **57 certified** and **15 provisional** |
| 31 accepted changes in 19 test files | [16 draft PRs on our fork](https://github.com/Farhan7-tech/commons-validator/pulls), none upstream |
| 23 final certificates | [All replayed after the run](docs/official-campaign.md#certificate-replay-23-of-23-final-certificates). One full official archive is public. |
| $48.01 of a $51.50 campaign cap | [Ledger](docs/official-campaign.md#campaign-ledger-official-campaign) combines Tirion estimates with provider-reported costs. |

**Where the crew stopped.** Gatekeeper left unchanged surviving mutations out of a recheck. It blocked three classes. A [local recheck](docs/official-campaign.md#post-run-revalidation-separate-provisional) recovered the evidence, but the 15 results still need publication and SonarQube approval. The crew left 85 items queued to stay within budget.

**Start the morning review** with [three decisions for maintainers](docs/morning-report.md) or jump to [all 21 actions in the corrected Gazette](runs/gs-official-20261218/gazette-corrected/gazette.md#full-action-list).

[Timestamped log · View raw on GitHub](runs/gs-official-20261218/run.sanitized.jsonl) · [Certificate manifest](runs/gs-official-20261218/certificates.manifest.json) · [Open issues](BLOCKERS.md)

The [campaign report](docs/official-campaign.md) predates integration. [PR #4](https://github.com/Farhan7-tech/graveyard-shift/pull/4) merged on December 20 and [passed SonarQube at `6a41856`](https://github.com/Farhan7-tech/graveyard-shift/runs/156307828494).

## How the agents work together

1. **Find a gap.** The [planner](src/pipeline/plan.ts) groups surviving mutations by method. The [Triager](src/agents/triager.ts) checks the documented behavior.
2. **Write and verify.** The [Tirion Writer](src/writer/tirion-writer.ts) adds a test. The [Docker verifier](src/verify/) reruns PIT. A different model [audits the assertions](src/agents/auditor.ts) against the documentation.
3. **Review and correct.** [Gatekeeper](src/gatekeeper/) checks each draft at its exact commit. On [ISSN PR #9](https://github.com/Farhan7-tech/commons-validator/pull/9), SonarQube flagged two possible sources of an exception. Tirion moved setup outside the assertion. [The issue count fell from one to zero](docs/official-campaign.md#sonarqube-correction-example-issnvalidator-fork-pr-9) even though both revisions passed the gate.

Omega saves checkpoints in SQLite. The coordinator records events in JSONL and checks existing Git refs before retrying interrupted work.

## Setup and commands

<details>
<summary>Build, test and run a campaign</summary>

After `npm ci`, use `npm run build` to compile. Run `npm run typecheck` and `npm test` separately or use `npm run check` for both. The provider test needs a discoverable Claude CLI even with a simulated runner. Set `GRAVEYARD_CLAUDE` to its absolute executable path if necessary.

**A real campaign spends money.** It requires Docker, Tirion CLI, model credentials and a budget. Follow the [operations guide](docs/operations.md) to prepare the target and baseline. State, target and baseline names are relative to `GRAVEYARD_WORK_ROOT` (default `.work/`).

```sh
npm run crew -- run --campaign <id> --state <name> --target <name> --baseline <name> --limit-usd <n>
npm run crew -- status --state <name>
npm run crew -- report --state <name>
npm run gazette -- --state <name>
```

To resume, repeat the original run command with the same state and arguments. See the [full command reference at release](https://github.com/Farhan7-tech/graveyard-shift/blob/6a41856a96a325ae6fb5ed9f659aa2c2f759d4d9/README.md#setup-and-commands) for source preparation and the paid crew drill. The free drill above is sufficient to test coordinator recovery.

</details>

### Security boundaries

Generated code runs in a resource-limited container with a read-only root, no network and no Docker socket. Gatekeeper opens drafts only on our fork. A human decides whether to merge. The [Auditor's judgement](docs/official-campaign.md#limitations-and-pending-owner-decisions) remains a model opinion. Replay checks the quoted evidence.

### Attestations

The owner [confirmed](docs/official-campaign.md#owner-attestations) read-only monitoring without intervention, no employer materials and acceptance of historical author email in Git history. Generated test commits reuse the base date for deterministic replay. The log and PR timestamps show when work occurred.

### AI tools disclosure

[Tirion](evidence/tirion-sessions.jsonl) was the primary development tool and wrote the generated tests. Omega ran the crew. Claude models handled triage and audit.

Claude Code coordinated development, captured status and [directly edited release documentation](https://github.com/Farhan7-tech/graveyard-shift/blob/6a41856a96a325ae6fb5ed9f659aa2c2f759d4d9/README.md#ai-tools-disclosure) on December 19. OpenAI Codex monitored the run read-only, verified the Windows replay and drill, designed the README and applied the seven-file release update. Codex also prepared the documentation cleanup and implemented the post-run Gazette summary, optional Discord delivery, tests and setup guide. Those follow-ups used no Tirion session. ChatGPT assisted with independent checks and ElevenLabs narrated the review video.

[Release checklist](CHECKLIST.md) · [Design decisions](DECISIONS.md) · [Experiments](EXPERIMENTS.md) · [Inspiration · Meta ACH](https://engineering.fb.com/2025/02/05/security/revolutionizing-software-testing-llm-powered-bug-catchers-meta-ach/) · [Apache-2.0](LICENSE) · [Notice](NOTICE)
