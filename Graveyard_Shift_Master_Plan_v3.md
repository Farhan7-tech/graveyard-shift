# Graveyard Shift | Master plan v3

**whoAMi_Champion · Solo · WeMakeDevs Night Shift · 17–23 December 2026 · All schedule times in IST**

> Your tests passed. The bugs survived.

**Decision** — Build a crew that improves Java tests overnight on a fork of Apache Commons Validator. For each proposed test, show the exact fault it catches, the source supporting the expected answer and a command a reviewer can run to check the evidence. Leave production code untouched.

**Status** — This is the complete implementation brief. It replaces previous drafts. No implementation, benchmark, account entitlement, approval or run result is assumed. Check existing work before creating anything. The plan defines project targets separately from event requirements.

## 1. Start here

Place this file in the project workspace. Start in Tirion. If another coding agent coordinates the work, it must delegate implementation to Tirion and disclose its own role in the README.

### Short kickoff prompt

```text
Read Graveyard_Shift_Master_Plan_v3.md as the single source of truth. Start Day 1 now. Inspect the workspace, preserve existing work and use Tirion as the primary builder. Implement and run the smallest real Omega → PIT → Tirion → verification → independent audit → certificate replay on a Commons Validator fork. Prove crash recovery separately. Work through P0 in milestone order, record commands, results, costs and blockers, and continue unblocked work. Keep P1/P2 locked. Use only approved resources. Never expose secrets, modify target production code, weaken gates, auto-merge or invent results.
```

### First working result

Find one change introduced by PIT that the existing tests miss. Get Tirion to add a JUnit test. Show it passing three times on the original implementation and failing on that exact change. Confirm the assertion has independent support. Reproduce those results from a clean checkout. A successful first run is more valuable than a dashboard.

## 2. Competition and delivery

The [event overview and scorecard](https://www.wemakedevs.org/hackathons/nightshift), [rules](https://www.wemakedevs.org/hackathons/nightshift/rules) and [schedule](https://www.wemakedevs.org/hackathons/nightshift/schedule) govern eligibility. Check for updates before submission.

- Register each participant. Build the new public submission repository, agents and SonarQube project during the event, from 17 December at 12:01 AM through 23 December at 11:59 PM IST. Use permitted personal resources and an authorized open-source target. Exclude employer assets, secrets and recycled work.
- Build primarily with Tirion. Run the agent team on Omega. Keep the event's unchanged SonarQube quality gate passing on the submission repository's main branch. Include an open-source license, README, setup steps and AI tool disclosures.
- Record at least six consecutive hours of real unattended work. Save timestamped logs. Demonstrate a genuine mid-job stop and recovery without repeating completed work. Judges may repeat the test themselves.
- Submit the public repository, SonarQube Cloud project link, qualifying log, working video of at most three minutes and sponsor feedback form. No staged outcomes or fabricated evidence.
- Target submission by **23 December at noon IST**. The official deadline is **11:59 PM IST** that day.

| Judged area | Points | Evidence to capture |
|---|---:|---|
| Tirion and SonarQube | 25 | Tirion building substantive crew code, genuine checks, findings and fixes where available, passing main gate |
| Omega | 25 | Real handoffs, on-disk progress, restart evidence and unattended log |
| Integration | 20 | Omega invokes Tirion for all target edits and reacts to Sonar findings on the correct revision |
| Usefulness and trust | 20 | A real library, tests-only diff, independent audit, reproducible results and honest deferrals |
| Demonstration | 10 | Understandable before/after case, both tools, recovery and handover |

Integration breaks ties. The morning report is judged separately. Prioritize evidence over interface polish.

## 3. Scope and release order

**P0 is the only active scope.** Finish one working path before widening the workload. Treat proof of recovery, safety, audit, replay and cost controls as essential. A first milestone can demonstrate a subset, but the qualifying campaign must use all P0 controls.

| Priority | Deliverables | When |
|---|---|---|
| P0 | One Omega worker, persistent queue and checkpoints, PIT baseline and method grouping, Tirion Writer, Docker verification, independent Auditor, portable certificates and replay command, budget controls, SonarQube checks, draft PRs, recovery drill, unattended campaign, Gazette v1 and submission evidence | Build first |
| P1 | Measured grouping comparison, Sonar-informed selection, aggregate score on a separate verified integration branch, read-only Night Watch page, richer report and trace export | Only after a valid six-hour campaign, verified evidence and green main gate |
| P2 | Extra workers, additional supported targets, notifications, voice digest or presentation extras | Only after submission materials are complete and if time remains |

Defer P1 and P2 entirely if they threaten the first submission. No Gradle support, new mutation engine, production fixes, unattended approvals, upstream PRs or automatic merges. The optional aggregate measurement must preserve the baseline and use only approved, verified changes.

## 4. Solo schedule and decision points

| Date | Work in order | Evidence required before advancing |
|---|---|---|
| Thu 17 Dec | Inspect tools and host. Connect Tirion and SonarQube. Create the crew and authorized target workspace. Exercise headless writing, real PIT and an Omega restart independently. Capture development footage. | G1. Target builds. Two identical baseline runs give stable mutation keys. A restricted Tirion edit works. Omega resumes across three interruption points. Capture computed gate results for the crew and target or record the precise blocker. |
| Fri 18 Dec | Connect the components. Run the first full local example, including the independent Auditor and certificate replay. Measure ten groups. | G2. At least one verified test replays successfully. Aim for three or more accepted groups out of ten and at most USD 1 per distinct verified mutation. Measure time and spend. |
| Sat 19 Dec | Complete PR handling, Sonar feedback, crash reconciliation and Gazette v1. Rehearse for 2–3 hours. | G3. One draft PR checked on its final commit, working recovery from a clean checkout, real log and report. Aim for five verified mutations and ten successful restart trials. |
| Sun 20 Dec | Fix rehearsal issues. Check queue depth, model limits, storage and remaining budget. Launch the qualifying run that night if ready. | G4. At least six consecutive unattended hours of useful work with a complete log and Gazette. Aim for ten verified mutations. Only the duration and evidence are event requirements here. |
| Mon 21 Dec | Validate artifacts and replay a certificate independently. Reserve the night for a second run if needed. | Qualifying log, main gate, PR revision, costs, actual counts and recovery demonstration checked. |
| Tue 22 Dec | Test setup from a fresh clone. Finish the README, disclosures, video, report and submission links. | Another reviewer can replay the evidence without access to the builder's private credentials. |
| Wed 23 Dec | Check all links and gate status, fill in feedback and submit early. | Record submission confirmation. |

If starting late, begin at the first unproven milestone. Keep the six-hour run intact and cut optional work. Separate a failed engineering target from a failed event requirement. Record any missed target and its impact.

## 5. Setup and first-day checks

1. **Workspace.** Inspect the current directory and Git status. Preserve existing work. Start a new event repository named `graveyard-shift` if needed. Keep the crew in TypeScript. Use a fork you control of [Apache Commons Validator](https://github.com/apache/commons-validator) for target changes. Pin its commit and preserve notices, license and required Apache file headers. Direct draft PRs to the team's own fork only.
2. **Tools.** Start with Node.js 22.18 or newer, TypeScript, SQLite, Docker, JDK 21 and Maven. Confirm the target actually builds. Use the official `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory` packages. Pin versions after a successful smoke test. Record tools, build plugins, models, mutators, network requirements and image digest. Never assume model names or flags from an earlier draft still work.
3. **Sponsor checks.** Try Tirion's `/config vortex` and verify actual results. If unavailable, record the limitation, check the organizer support channel and use real SonarQube Cloud CI. Use SonarQube MCP if available. Distinguish CI from Vortex in the demo. Confirm the event gate and what a test-only PR measures. Capture the submission project's main status and the target PR status separately. A pending or uncomputed gate cannot pass.
4. **Host.** Check the existing VPS for Docker access, disk, memory and CPU. Planning target is 4 vCPU, 8 GB RAM and 40 GB free disk. Prefer an isolated host. If shared, use an unprivileged account isolated from other workloads and credentials. Never grant generated code access to the Docker socket. If isolation cannot be provided, use another approved isolated machine. No new VM purchase is assumed.
5. **Evidence.** Create `CHECKLIST.md`, `DECISIONS.md`, `EXPERIMENTS.md`, `BLOCKERS.md`, `.env.example` with placeholders, ignore rules, and `runs/`. Record actual commands, revisions, timestamps, exit codes, costs and evidence paths. Keep access tokens and sensitive raw data out of artifacts. Capture real Tirion work from day one.

Work locally when an account, token or publish permission is missing. Document the exact action that is blocked and continue independent steps. Do not provision paid resources, post publicly or make external changes outside granted access.

## 6. One worker, three decisions

Omega runs the Triager and Auditor and supervises the Tirion Writer. Use deterministic programs for measurements, validation, Git operations and reporting. Start with one leased work item at a time.

| Stage | Responsibility | Output |
|---|---|---|
| Scout and Mutator | Run PIT on selected classes with existing tests, parse complete XML and record a reproducible baseline | Stable mutation keys, original statuses and report hashes |
| Clusterer | Group by class, method and descriptor, then mutation family | Work items of at most six related mutations |
| Triager on Omega | Identify the behavior at risk and cite a possible contract. Flag contradictions or likely equivalent changes for review. | Typed test brief or a recorded reason to defer |
| Writer in Tirion | Generate a minimal JUnit test in the permitted new test file | Patch, session reference and cost |
| Verifier | Check the diff, run the test, full suite and targeted PIT in isolation | Machine verdict with named test and exact mutation |
| Auditor on Omega | Use a different model to check the expected result against independent evidence | Supported, held, suspected bug or uncertain |
| Gatekeeper | Assemble accepted changes by class, check final revision and handle Sonar feedback | Draft PR with verified head or explicit blocker |
| Certifier and Reporter | Bind artifacts to the final patch and render the ledger | Replayable certificates and Graveyard Gazette |

Store the campaign, item, attempt, baseline key, status, cost and evidence references in SQLite. Validate handoffs against schemas. A model's statement can never advance a machine check. Record a local certificate as provisional until the final revision and external gate are known.

### Target selection and mutation identity

Start with validators whose behavior can be checked against public documentation, such as ISBN check digits. Search for an actual missed change before choosing the demo. If the first class lacks useful cases, expand to other documented classes. If the library itself is unsuitable, use [cron-utils](https://github.com/jmrozanec/cron-utils) as a replacement target and repeat the baseline. Support one active target.

Pin the base revision and production bytecode environment. Use class, method, descriptor, bytecode indexes and mutator for mutation identity. Keep the source line as display information. Confirm keys are stable across two identical baseline runs. Separate `SURVIVED` from `NO_COVERAGE` and report their counts separately. Prefer boundary and branch cases first. Split remaining members into single follow-ups once, then record unresolved items. Do not count timeouts or tool errors as caught mutations.

### Three separate privilege boundaries

- **Writer.** Use Tirion headlessly in a disposable worktree. Supply only its required model credentials. Verify `--prompt`, structured results, timeout, permission controls and noninteractive failure behavior against the installed CLI. Disable shell execution. Restrict writes to the new test file under `src/test/java/`. Reject unexpected diffs, symlinks, deletions and changes to existing tests. If controls cannot be enforced, stop automated writing.
- **Test runner.** Treat generated code as untrusted. Run Maven and PIT offline in a non-root container with no network, no inherited secrets, a read-only root and dependency cache, disposable build storage, dropped capabilities, process and resource limits and an outer timeout. Preload approved dependencies separately. Use a throwaway copy without Git credentials. Never publish files from that copy directly.
- **Gatekeeper.** Keep scoped GitHub and Sonar credentials here. Never execute generated code in this process. Apply only verified patches from trusted storage. Disable Git hooks. Protect main and prevent bypass. Separate credentialed publication and scanning from untrusted test execution in CI as well.

## 7. Acceptance rules

### Machine verification

1. Compare the candidate with the pinned base and the last accepted class revision. Allow only the new `<Class>GraveyardTest.java` file and additive tests within it. Preserve previously accepted tests. Verify the production tree, build files, CI, configuration and original tests are unchanged.
2. Reject missing assertions, disabled tests, reliance on order or unseeded randomness, sleeps, private reflection, mocks of the class under test and new dependencies. Return precise failures to Tirion for at most two correction rounds per group.
3. Run the new test three times against unmodified production code. Require real execution, no skips and three passes. Run the complete Maven verification suite, including project-specific checks.
4. Run targeted PIT with the same mutation settings as the baseline. Validate XML output and test attribution using the installed version's full mutation matrix. Require the identical baseline key to be `KILLED` with the named new test listed as a killing test. If attribution is ambiguous, isolate the generated test and rerun. If still ambiguous, hold it.
5. Save raw artifacts, exact commands, tool versions, result counts, exit codes and hashes. If the class has several accepted tests, repeat the full suite and confirm every claimed detection at the final head. A change to the patch invalidates the affected verification and audit.

### Independent Auditor

Run once for each machine-verified candidate revision, covering every assertion. Provide the diff, relevant source, Javadoc, trusted specifications and established tests. Exclude the Writer's reasoning. Require an explicit link from each expected value to a cited source, version or path, exact quote and explanation. Check the quoted text against pinned material. A matching quote proves the text exists. Whether it supports the assertion remains a judgment.

| Verdict | Action |
|---|---|
| Supported | Continue only when every assertion is supported and every machine check passed. |
| Unsupported | Hold the test for review. Current behavior alone is insufficient. |
| Contradiction | Record a suspected bug with the source and observed behavior. Exclude that test from the PR. |
| Uncertain, missing quote, error, malformed output or timeout | Park the item with its reason and continue other work. |

Label the audit `llm-judgement`. A surviving mutation is a test-coverage finding, not a confirmed production defect. A detected mutation demonstrates the specific behavior the test distinguishes. It cannot establish general correctness.

### One draft PR per class

Use a stable branch such as `graveyard/<campaign>/<Class>-<hash8>`. Make one commit per accepted group on the current class head. Close the batch at eight groups or when the class is exhausted. Recheck all accepted tests together, then push once and open or update one draft PR targeting the fork's main branch. Reuse an existing PR for the branch.

Only accept a passing SonarQube result for that exact head SHA. Stale, pending, failed, missing or timed-out results block readiness. For a new issue in an editable test, send the finding to Tirion for one correction round. Repeat the affected machine checks, independent audit, final suite, PIT attribution and certificate generation. Check Sonar again on the new SHA. If still failing, remove the responsible change from the candidate, park it and revalidate the remaining batch. If the cause is unclear, hold the entire batch. Never bypass a gate or merge automatically.

## 8. Replayable Proof-of-Kill certificates

Implement `scripts/verify-certificate.sh <certificate.json>`. Issue a certificate for each accepted test change. Include a human-readable view and portable JSON. The canonical body identifies the campaign and group, target and base, final candidate commit, production tree, patch and report hashes, verifier image digest, JDK, Maven, PIT, plugins, mutators, commands, mutation keys, baseline and final outcomes, killing test names, audit evidence and resource use. Archive the base-to-final patch and any inputs required for replay.

Compute `certificate_id = sha256(JCS(body))` using [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785). Place the ID outside the body. Keep the Sonar project, PR, analysis, head, timestamp, status and link in a separate external block. The body hash does not authenticate the external record. Reissue affected certificates when the revision changes.

Print three independent results.

| Result | What the command checks |
|---|---|
| INTEGRITY | Recompute the body and stored artifact hashes. Explain missing or changed inputs. |
| REPRODUCED | Rebuild from the pinned base in the pinned verifier, reproduce the baseline, apply the verified patch, check production is unchanged and reproduce the original pass and named mutation detection. Compare outcomes, since timestamps and run logs vary. |
| EXTERNAL | Show the recorded Sonar result, the matching revision and whether independently re-queried. Clearly label unavailable external verification. |

Document prerequisites, artifact locations and expected runtime. Local replay must work without model calls or private API secrets after the necessary public artifacts are available. Test one clean replay and one deliberately corrupted copy in automated tests. A hash match alone cannot pass reproduction.

## 9. Recovery and the qualifying campaign

Use durable Omega workflows and a persistent queue. Checkpoint at each completed step and save evidence atomically. Keep immutable references to finished artifacts. Key operations by campaign, source revision, group, phase and candidate revision. Maintain a renewable lease and reject stale workers. On restart, reconcile the external state before retrying any operation.

| Interruption | Resume behavior |
|---|---|
| PIT or Maven | Reuse valid complete results. Discard incomplete output and repeat only the interrupted check. |
| Tirion in progress | Check the supervised child, recorded session, cost and saved patch. Reuse completed work. If the outcome is uncertain, reconcile or park it before another paid call. |
| Commit, push or PR creation | Look up the recorded commit, remote branch and existing PR before acting. Reuse matching objects. Stop on an unexpected revision. |
| Sonar or certificate creation | Query the exact head, reuse verified evidence and regenerate missing derived output only. |
| Journal entry left in progress | Treat its outcome as unknown. Check the real effect and record the resolution before resuming under a linked attempt if needed. |
| Report generation | Render from the ledger to a temporary file and rename atomically. |

**Recovery drill.** Provide `scripts/pull-the-plug.sh` and a documented restart command. Use the real crew on a small target subset. Stop the coordinator mid-job, restart with the same campaign and show unchanged completed IDs, no repeated completed model calls, no duplicate PRs and successful continuation. Test after a saved step, during verification and around an external action. A local fixture can support automated testing. Show real execution in the submission. Never stage a result to fill a missing demo outcome.

**Qualifying run.** Perform the manual drill separately. Budget for 6.5–7 hours and establish an uninterrupted six-hour window without answers, edits, manual restarts or approvals. Route uncertainties to the morning queue. Preserve any genuine failures. If continuity is uncertain, run a fresh full window. No idle padding, fake timestamps or duplicate work to extend duration.

Write timestamped JSONL under `runs/<campaign>/` with UTC times, run and item IDs, handoffs, checkpoint references, revision, disposition, retries, cost and evidence links. Include start, finish and actual elapsed time. Keep logs free of secrets at capture. Preserve the qualifying log and distinguish rehearsals and recovery drills.

## 10. Budget and workload

Use the existing VPS if suitable. **Estimated total model spend is USD 75–125. The absolute project ceiling is USD 150, subject to the user's approved spending limit.** The lower limit controls. This plan authorizes no purchases or increases. Track development, pilots, rehearsals, retries, qualifying work and any rerun together.

- Before each paid call, reserve its worst-case cost under explicit token or session limits. Reconcile reported usage with a versioned price table. Avoid double-counting a Tirion session as an Omega model call. If pricing or limits cannot be established, hold the call.
- Measure ten groups. Report attempted and accepted groups, distinct verified mutations, cost per group, cost per verified mutation and wall time. Include failed attempts. If no mutations qualify, mark cost per verified mutation undefined.
- Planning estimate for a single worker is 7–12 minutes per group, roughly 30–50 groups in six hours. Replace with measured throughput. Verify enough distinct eligible work remains after the rehearsal.
- Estimate the campaign allowance as `measured cost per group × measured groups per hour × 6.5 × 1.2`. Protect a reserve for in-flight work and the report. If the remaining approved budget is insufficient, reduce per-group expense, remove redundant calls or use an approved cheaper model and remeasure. Preserve every verification step.
- Stop accepting new items once the reserve is reached. If the campaign ends early, report its true duration and address the shortfall before retrying.

## 11. Morning report, demo and handoff

**Graveyard Gazette v1** is one static HTML page plus Markdown rendered from the same ledger. Lead with the review decision, elapsed unattended time, real spend, gate status and links to the highest-priority work. Separate original survivors, uncovered cases, distinct confirmed detections, accepted tests, held tests, suspected bugs and unresolved work. Report restarts honestly, including zero. Link one certificate, one replay command and the relevant PR or blocker.

Keep the themed sections short. Use *Obituaries* for verified detections, *Held for Questioning* for unsupported assertions, *Coroner's Report* for possible bugs, *Most Wanted* for unresolved cases and *The Ledger* for cost and recovery. Hide empty detail panels but keep zero counts in the summary. Never add per-PR improvements into a repository-wide score. Publish a score change only after measuring the combined revision against the same baseline configuration.

### Video outline · 175 seconds

| Time | Real footage |
|---|---|
| 0–15 s | Show a passing suite and one behavior the suite missed. Explain the two outcomes in ordinary language. |
| 15–45 s | Show Tirion building the crew, genuine Sonar checks and the main gate. |
| 45–85 s | Follow one Omega handoff through Tirion, the named test, PIT evidence, Auditor and revision-specific PR check. |
| 85–125 s | Stop and restart the coordinator. Show saved progress and evidence that completed actions did not repeat. |
| 125–160 s | Open the Gazette and replay a certificate. Show a held test or suspected bug only if genuinely observed. |
| 160–175 s | Show the qualifying log, actual outcomes, unresolved work and the reviewer action. |

Distinguish the qualifying run, separate recovery drill and any time compression. Record each successful milestone as it happens. If a result is absent, say so. Do not claim this is the first AI mutation tester. Credit [PIT](https://pitest.org/), [Meta ACH](https://engineering.fb.com/2025/02/05/security/revolutionizing-software-testing-llm-powered-bug-catchers-meta-ach/) and relevant prior work. Emphasize what reviewers can independently check.

### Final checklist

- [ ] Public crew repository, license, tool disclosures, target attribution and reproducible setup from a clean checkout.
- [ ] Actual Tirion development evidence and Omega handoffs. Full qualifying log with six consecutive unattended hours.
- [ ] Unchanged event gate green on main. Separate PR evidence linked to the analyzed revision. Report held items honestly.
- [ ] One-command recovery drill, passing local certificate replay, morning report and accessible artifacts.
- [ ] Video tested while signed out, at most three minutes. All public links checked for secrets and access.
- [ ] Sponsor feedback completed, project submitted and confirmation recorded. Optional social posts require separate authorization.

## 12. Operator references

Use [event resources](https://www.wemakedevs.org/hackathons/nightshift/resources), the [Omega cookbook](https://github.com/future-agi/omega/blob/main/examples/cookbook/README.md) including recipes 39, 41, 46 and 52, [Tirion automation](https://www.tirioncode.com/docs/automation/), [Vortex setup](https://www.tirioncode.com/docs/vortex/), [SonarQube Cloud plans](https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/managing-subscription/subscription-plans) and [PIT for Maven](https://pitest.org/quickstart/maven/). Verify the installed interfaces before relying on them.

At each milestone report what ran, the evidence path, what failed, remaining budget and the next unblocked action. Distinguish measured results from planned targets throughout.
