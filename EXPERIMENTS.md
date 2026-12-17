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
