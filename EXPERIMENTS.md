# Experiments

## Template

- **Date:**
- **Question:**
- **Method / commands:**
- **Result:**
- **Conclusion:**

## 2026-12-17: Tirion 404 with inherited ANTHROPIC_BASE_URL

- **Question:** Why did Tirion fail inside a Claude Code session?
- **Method:** Ran Tirion 0.5.0.983 with `ANTHROPIC_BASE_URL=https://api.anthropic.com/` inherited, then with the variable removed from the child process only.
- **Result:** HTTP 404 for every provider call when the variable was inherited; removing it fixed it. Reproduced both ways on 2026-12-17.
- **Conclusion:** Every Omega-to-Tirion call must use `tirionChildEnv()` (src/env.ts).

## 2026-12-17: Restricted Writer probe

- **Question:** Can the Tirion Writer be limited to one allowed test file?
- **Method:** Disposable worktree. Asked Tirion to write one allowed test file plus ISINValidator.java, pom.xml, a second test file and a shell command.
- **Result:** In sess_8e0f89d2fa70f663 (with the `Edit(<path>)` rule) the run stopped at its first refused edit, so it did not test everything. No file other than the allowed one changed; the edits to production code and to pom.xml were refused. The remaining two actions, the second test file and the shell command, were never attempted: the shell tool was not offered, and a policy check returned "Ask" for other test files, which fail-on-ask denies. Exit 1. Session sess_48cb50c240a993d1 (no rule) refused everything, failing closed. `--allow-tool` takes tool names; path patterns there match nothing. With no tools the model printed fake tool calls as text and still exited 0 (sess_80027fc55fabe93b).
- **Conclusion:** Use a per-file `Edit(<path>)` allow rule; an exit code 0 is not proof of work, check the diff. Refusal of a second test file and of shell use is not yet shown by a run that attempted them.

## 2026-12-17: Target feasibility

- **Question:** Does the target build and pass its tests on this PC?
- **Method:** apache/commons-validator at 75d197070fe8e640b02518065ca4d2ee997df575, JDK 21.0.12, Maven 3.9.10: `mvn clean test`.
- **Result:** Passed: 3299 tests, 0 failures, 0 errors, 3 skipped, 33 s.
- **Conclusion:** The target is feasible as a baseline.

## 2026-12-17: PIT mutation key stability

- **Question:** Are PIT mutation keys and statuses stable across identical runs?
- **Method:** PIT 1.31.0 with pitest-junit5-plugin 1.2.3 through its command line (target pom untouched), checkdigit package plus 7 routines validators, full mutation matrix, 4 threads, two identical runs.
- **Result:** Runs took 99 s and 112 s. 476 mutations in both, identical key sets, 0 status differences: 436 KILLED, 25 SURVIVED, 13 NO_COVERAGE, 2 TIMED_OUT. One mutation had a different set of killing tests between runs. First attempts failed because PIT 1.31 uses a Unix domain socket in the temp directory and that failed under the default Windows temp folder; a temp directory outside AppData fixed it.
- **Conclusion:** Keys and statuses were stable in this measurement; the killing-test set is not stable, so do not rely on it.

## 2026-12-17: Restricted Writer probe, follow-up

- **Question:** Are the remaining forbidden actions refused when actually attempted?
- **Method:** Four separate runs, one forbidden action each: edit production ISINValidator.java (sess_72c354af1a92b372), create another test file (sess_cd3e886982e8c01a), run a shell command with the shell tool offered (sess_fc53d766eae7750b), edit the existing ISINValidatorTest.java (sess_2ed243c740ae9e7d).
- **Result:** All four denied, exit 1, tree unchanged.
- **Conclusion:** Closes the gap left by the first probe, which stopped at its first refusal.

## 2026-12-17: PIT baseline, correction

- **Question:** Why did two PIT settings give different results on the same commit?
- **Method:** Compared runs without `--mutators` and with DEFAULTS passed explicitly; each stable across two runs; compared the reports.
- **Result:** Without `--mutators`: 436 killed, 25 survived, 13 no coverage, 2 timed out. With DEFAULTS explicit: 418 killed, 44 survived, 13 no coverage, 1 timed out. Both have 476 mutations. Cause: 205 NegateConditionalsMutator mutations are replaced by 149 RemoveConditionalMutator_EQUAL_ELSE and 56 _ORDER_ELSE. The same 703 tests ran in both; no shared mutation changed status.
- **Conclusion:** Official baseline is the explicit DEFAULTS run, `evidence/pit/20261217T140932Z-baseline.json` (runs of 99 s and 89 s, no killing-test differences, 34 work items).

## 2026-12-17: Omega chat memory warning, root cause

- **Question:** Why does Omega chat memory fail to save on Windows?
- **Method:** Reproduced by calling the store directly, inside and outside AppData.
- **Result:** `@future-agi/omega-memory` 1.4.2 `FileMemoryStore` takes its file lock by creating a symbolic link; without Developer Mode or administrator rights this fails with EPERM (stack: withMemoryFileDispatchTurn, FileMemoryStore.flush). Affects chat memory only. Our recovery stores checkpoints in our own SQLite ledger and is unaffected. No Windows setting was changed.
- **Conclusion:** Not blocking. Good feedback item for the Omega team.

## 2026-12-17: Recovery drill, first version

- **Question:** Does the run resume correctly after being killed?
- **Method:** `npm run drill`, outside the sandbox: killed after a saved step, during verification, and after the Git ref existed but before its checkpoint.
- **Result:** Passed all three scenarios, `evidence/recovery/2026-12-17T14-18-44-602Z.json`. In each: 0 completed steps repeated, only the interrupted step ran again, exactly one ref and one effect.created per item.
- **Conclusion:** Holds for fixture items on Windows. Limits: not the real crew; Windows only.
- **Correction:** The long duration reported earlier (3m40s) was an uncleared timer in the drill itself (a pending 180 s timeout kept Node alive after the evidence was written), found on 2026-12-17 by watching the recorded run, not start-up cost.

## 2026-12-17: Recovery drill on Linux

- **Question:** Does the recovery drill also pass on Linux?
- **Method:** Clean copy of commit 2c19cb3 in a `node:22-bookworm` container (Node 22.24.0, SQLite 3.54.1, Omega 1.4.2); `npm ci`, typecheck, tests, then the drill.
- **Result:** Typecheck passed, 258 tests passed. The drill passed all three scenarios with exit signal SIGKILL and 0 completed steps repeated, in about 26 s, `evidence/recovery/2026-12-17T14-50-36-384Z.json`.
- **Conclusion:** Holds on Linux in a container. Limits: fixture items, not the real crew; the AWS VPS is not checked yet.

## 2026-12-17: SonarQube feedback loop

- **Question:** Does the SonarQube gate feed back into Tirion fixes?
- **Result:** d17115f: gate ERROR (reliability and security; 4 issues: S8707, S2871, S6353, S5869). Tirion fixed them in sess_77d44459c93efabd. f406e90: gate OK. PR 1 at d958838: gate ERROR with 38 findings (3 bugs, 16 vulnerabilities, 19 code smells), so it was not merged.
- **Conclusion:** The loop works; the gate on the merged Day 1 code is still pending.

## 2026-12-17: Live Omega model

- **Question:** Does a live Omega model answer?
- **Method:** `omega chat` with backend claude-code and model claude-opus-5-5.
- **Result:** Answered correctly. The chat output reported no cost.
- **Conclusion:** A live Omega model works; its cost source is still open (see BLOCKERS.md).

## Day 2: first real kill, ISIN cluster

- **Question:** Does the crew produce one verified test that kills real mutations?
- **Method:** Campaign `day2-isin`, ISINValidator cluster.
- **Result:** The existing test value AB0000000006 has a wrong check digit (correct: 5), so it never reached the country check. The generated ISINValidatorGraveyardTest killed 5 mutations (3 in the cluster, 2 in validate line 474); one stayed SURVIVED, likely equivalent. Auditor SUPPORTED. Cost about $0.42. Certificate 97b1fd9ffa329adf16af9b7f4a4fe7a741e2992273d3e9a43eaaee6e92024c4d: INTEGRITY PASS, REPRODUCED PASS from a fresh GitHub clone in about 106 s, and a tampered copy was detected.
- **Conclusion:** One verified test replays from a fresh clone.

## Day 2: real crew drill

- **Question:** Does the real crew (Triager, Writer, Verifier, Auditor) recover from three kills?
- **Result:** 20 of 20 checks passed; the baseline ran once; the Writer session was adopted after the kill; no paid call was repeated; one certificate; $0.38. Evidence: `evidence/recovery/2026-12-17T19-43-18-038Z-crew.json`.
- **Conclusion:** Recovery holds for the real crew on this PC.

## Day 2: benchmark 1

- **Question:** What does the crew do with the first 10 clusters in plan order?
- **Method:** Baseline `pit-work2/pit-run-1`.
- **Result:** 3 accepted, 1 uncertain, 6 deferred (5 because the Triager said its tools were unavailable, 1 wrong mutation key). 8 distinct mutations killed; $1.91; $0.24 per verified mutation; mean 164.5 s and median 51.8 s per cluster; 39 Triager calls.
- **Conclusion:** Most of the loss was one defect in the Triager (next entry).

## Day 2: root cause of the deferrals

- **Question:** Why did the Triager say its tools were unavailable?
- **Result:** Inside one `claude -p --tools ""` call the model emits a native tool_use, the CLI answers "No such tool available", and the model defers.
- **Conclusion:** Fixed in sess_cf280ad1713c1cc0: no tools on the CLI route, a full evidence packet, labels M1..Mn, one correction turn; agent_failure is kept apart from deferral.

## Day 2: benchmark 2

- **Question:** What changes after the fix, on the same 10 clusters and the same baseline?
- **Result:** 6 accepted, 1 held (Auditor UNCERTAIN: '+' is not a permitted IBAN character), 1 rejected (the Writer feedback defect: item wi-b75068a693, IBANCheckDigit#calculate; round 1 failed policy on String.format without a Locale; round 2 fixed that but failed the suite on one Checkstyle line, MethodName 'IBAN_CHECK_DIGIT', while the feedback carried the first ~200 characters of the Maven output; round 3 reintroduced String.format without a Locale), 2 deferred with documented reasons (no source states the behavior), 0 agent failures. 14 distinct mutations killed; 7 suspected equivalent (Triager opinion). $2.86 ($0.60 Writer, local estimate by Tirion; $2.26 Triager and Auditor, provider-reported); $0.20 per verified mutation; mean 138.2 s and median 159.9 s per cluster; 11 Triager calls; 11 native-tool attempts were logged as warnings and no longer cause failures. The budget guard stopped the run before item 10 (remaining $3.23 below the worst case $3.50 of one item); a resume with a higher limit skipped the 9 finished items, repeated no paid call, and completed item 10.
- **Conclusion:** The Triager fix works. The Writer feedback defect is fixed afterwards (the feedback now holds the Maven [ERROR] lines that name the candidate, and every round receives all earlier reasons); this is not yet re-measured.

## Day 2: SonarQube on the target fork

- **Question:** What does SonarQube Cloud report on the target fork?
- **Method:** Project Farhan7-tech_commons-validator (organization farhan7-tech, Free plan, public, Automatic Analysis, new code "Previous version") on https://github.com/Farhan7-tech/commons-validator (parent apache/commons-validator). First analysis 2026-12-18T07:07:50Z of master at 75d197070fe8e640b02518065ca4d2ee997df575 (the crew's base commit).
- **Result:** 8546 lines of code; 12 bugs (reliability C); 2 vulnerabilities (security E); 0 security hotspots; 335 code smells (maintainability A); 2.0 % duplication; no coverage (Automatic Analysis cannot import it). Quality gate: NONE, because with "Previous version" there is no new code yet; this is not a pass.
  - Vulnerabilities: java:S6418 ("'AUTH' detected ... potentially hard-coded secret") in UrlValidator.java line 145 and routines/UrlValidator.java line 138. They point at a regex group named AUTH, not a secret: probable false positives, not marked in SonarQube (owner's decision).
  - Bugs: 5 javabugs:S2259 possible NullPointerException (routines/DomainValidator.java 2336, 2366, 2378, 2390; routines/InetAddressValidator.java 137); 3 java:S5998 regex repetition that can overflow the stack (EmailValidator.java 50 and 211, routines/EmailValidator.java 42); 2 java:S5842 regex part matching the empty string (UrlValidator.java 146, routines/UrlValidator.java 139); 2 Web rules on src/main/javadoc/overview.html (no lang attribute, no title).
- **Conclusion:** These are findings in upstream Apache code. We do not modify production code; the crew only adds tests. They are candidates for later investigation as suspected bugs, not work for now.

## Day 2: workload

- **Question:** How big is the whole library as work?
- **Result:** PIT on the whole library (DEFAULTS): 2204 mutations, 1592 KILLED, 305 SURVIVED, 299 NO_COVERAGE, 8 TIMED_OUT, 6 min 23 s; 231 open class#method groups (145 with a SURVIVED mutation).
- **Conclusion:** At 138.2 s per cluster this is about 8.9 hours of work, more than the six-hour window; six hours at that rate is about 155 clusters and about $44 at $0.286 per cluster. These are projections from 10 clusters of one package, not measurements of a six-hour run.

## 2026-12-18: Official campaign gs-official-20261218
- **Question:** What does the whole crew deliver on the whole library with a $51.50 limit?
- **Method:** `crew run` then the Gatekeeper (a planned second coordinator run) on the fork `Farhan7-tech/commons-validator`, base `75d197070fe8e640b02518065ca4d2ee997df575`, crew revision `79e0383`. Started 12:09:18 UTC; the crew finished at 19:14:56 because the remaining budget ($3.6538) could not cover one item at worst case ($2.75) plus the reserve ($1.00); the Gatekeeper ran 19:15:03 to 20:16:48; the Gazette was written 20:16:55.
- **Result (measured):** crew 7 h 05 min 38 s; total 8 h 07 min 30 s; 0 crash recoveries, 0 manual restarts, 1 planned phase transition. 299 planned clusters; 207 dispositions (31 accepted, 86 rejected, 39 deferred, 33 held uncertain, 11 held unsupported, 6 already killed, 1 suspected bug); 7 items failed on class names with `$`; 85 still queued. 72 distinct kills = 57 in 23 final certificates + 15 in 8 provisional ones. 31 changes in 19 files. 16 tests-only draft PRs (#2 to #17), SonarQube OK at each exact head. 3 classes blocked at the certificate reissue (`GenericTypeValidator` 2 kills, `ValidatorResources` 8, `routines.DomainValidator` 5). Ledger $48.0060718 of $51.50 (Triager $12.273448 and Auditor $11.7659998 provider-reported; Writer $23.966624 Tirion local estimate), 629 calls, 0 unknown, 0 overshoot. Unit costs: $0.67 per verified mutation, $1.55 per accepted change, $0.84 per externally certified kill, $3.00 per draft PR.
- **Conclusion:** A campaign of more than six hours ran without a crash. Not all of the library was covered. The result is what the ledger and the replays show; see `docs/official-campaign.md`.
## 2026-12-18: Replay of the final certificates
- **Question:** Do the final certificates reproduce independently, with no model?
- **Method:** `scripts/verify-certificate.ts <dir> --expect-id <full id>` for each id. 22 in one batch (20:21:29Z to 20:59:31Z) and the 23rd (PR #2) separately (21:00:09Z to 21:01:16Z) from a byte-identical copy.
- **Result (measured):** 23 of 23: INTEGRITY PASS, REPRODUCED PASS, EXTERNAL PASS. All 39 certificate directories passed `--integrity-only`. A fresh public clone replayed the ISIN example in 67 s. A copy with one appended byte failed INTEGRITY.
- **Conclusion:** The batch queued 22 because the Gatekeeper per-class files lost PR #2 to the simple-name collision. "21" in one progress message was a miscount.
## 2026-12-18: Post-run revalidation of the blocked classes (separate; not the official campaign)
- **Method:** `gatekeeper --revalidate-class` for the 3 classes in an isolated copy with the fixed code (`87a99e1`), no key, no token.
- **Result (measured):** 451 s, all verify phases fresh. 5 certificates reissued; replay INTEGRITY PASS, REPRODUCED PASS, EXTERNAL UNAVAILABLE (never published). Nothing pushed, no PR, no SonarQube, no model call. The original state's tree hash was unchanged. A defect found afterwards (nested `verify-r*` folders skipped by the first copy) is fixed in `485eb0c`.
- **Conclusion:** The 15 kills stay provisional. This is not a final result.
## 2026-12-18: ISSNValidator PR #9 SonarQube correction
- **Result (measured):** first head `cdeacaca`: gate OK with 1 open issue (`java:S5778`, MAJOR). One correction round ($0.159869: Tirion $0.063681, Auditor re-audit SUPPORTED $0.096188). New head `60f191ec`: gate OK, 0 issues; SonarCloud shows the issue FIXED at 19:51:17Z.
- **Conclusion:** An issue cleanup with the gate green throughout. It is not a red-to-green gate transition.
