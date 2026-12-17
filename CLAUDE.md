# CLAUDE.md — Graveyard Shift

Graveyard Shift is a crew that improves Java tests overnight on a fork of Apache Commons Validator (PIT mutants, Tirion Writer, Docker verification, independent Auditor, replayable certificates). `Graveyard_Shift_Master_Plan_v3.md` is the single authoritative brief. Read it before planning. If this file and the plan disagree, the plan wins.

## 1. Roles

- **Tirion** is the primary coding agent. It writes ALL application code, tests, configuration, scripts and documentation.
- **Claude Code** does architecture, planning, delegation, infrastructure operations, review and independent verification ONLY.

## 2. Hard rules for Claude Code (every implementation task)

- Invoke the Tirion CLI to do the actual work.
- NEVER use Claude's own Write or Edit tools on files in this repository.
- NEVER use shell commands (heredocs, `sed -i`, redirection, scripts) to write or change project files.
- Show the Tirion invocation and its execution result to the user.
- Record the Tirion session ID, timestamps, cost and changed files in the development evidence.
- If Tirion fails: investigate, then retry through Tirion. NEVER silently fall back to writing code yourself. If it stays blocked, report the blocker.
- NEVER run `Graveyard_Build.mjs` from inside a Claude Code session (it starts Claude recursively). That launcher is for the human's own terminal.

Permitted directly for Claude:
- Reading files, searching, reviewing.
- `git status`, `git diff`, `git add`, `git commit`, `git push` of Tirion-written work, after verification.
- Running tests and builds.
- GitHub and SonarQube operations.
- Temporary briefs and raw logs stored OUTSIDE the repository.

## 3. How to call Tirion

Claude Code sessions export `ANTHROPIC_BASE_URL=https://api.anthropic.com/`, which makes Tirion fail with a 404. Remove the variable from Tirion's child process ONLY. Never unset it in Claude's own environment or in Windows settings.

Bash:

```bash
env -u ANTHROPIC_BASE_URL tirion --prompt @brief.md --format result-json --result-file result.json --timeout 1200
```

PowerShell (child process, so the parent session keeps its variable):

```powershell
powershell -NoProfile -Command "Remove-Item Env:ANTHROPIC_BASE_URL -ErrorAction SilentlyContinue; tirion --prompt '@brief.md' --format result-json --result-file result.json --timeout 1200"
```

Omega-to-Tirion calls MUST apply the same child-only removal of `ANTHROPIC_BASE_URL`.

Keep `brief.md` and `result.json` outside the repository (temp or scratch directory).

## 4. Verification before any commit

1. Review the full diff (`git diff`) against the brief.
2. Run typecheck and tests.
3. Scan the diff for secrets (keys, tokens, `.env` contents, credentials).
4. Record the actual results, failures included.

NEVER claim success without executed evidence. A failing or unrun check is reported as such.

## 5. Project constraints

- **P0 only.** P1 and P2 are locked until a valid six-hour campaign, verified evidence and a green main gate exist.
- **Omega** is the agent runtime. Use only `@future-agi` scoped packages. NEVER use anything from the `@omega` scope. Pin the version at `1.4.2`.
- NEVER modify the target's production code. Tests-only diffs.
- NEVER open pull requests against upstream Apache. Draft PRs go to our own fork only.
- NEVER force-push or auto-merge.
- NEVER weaken the SonarQube quality gate or add exclusions to improve results.
- NEVER fabricate evidence or invent results. NEVER expose secrets.
- NO purchases.
- The Auditor MUST use a different model from the Writer.
- No unattended approvals.
- The master plan is authoritative.
