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

## 2026-12-17: Live Omega model

- **Question:** Does a live Omega model answer?
- **Method:** `omega chat` with backend claude-code and model claude-opus-5-5.
- **Result:** Answered correctly. The chat output reported no cost.
- **Conclusion:** A live Omega model works; its cost source is still open (see BLOCKERS.md).
