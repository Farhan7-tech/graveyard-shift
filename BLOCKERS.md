# Open issues

Updated 21 December 2026. The [campaign report](docs/official-campaign.md) records the state before integration. [PR #3](https://github.com/Farhan7-tech/graveyard-shift/pull/3) and [PR #4](https://github.com/Farhan7-tech/graveyard-shift/pull/4) subsequently merged. [SonarQube passed on 6a41856](https://github.com/Farhan7-tech/graveyard-shift/runs/156307828494).

## Decisions for maintainers

- **Keep 15 mutations provisional.** Gatekeeper omitted unchanged survivors during a recheck. The fix in `c1a6eba` allowed local revalidation. Five reissued certificates cover nine mutations, and three retained certificates cover six. The [three blocked classes](docs/official-campaign.md#the-three-blocked-classes) still need publication on the fork and a passing SonarQube result at each final commit.
- **Investigate the empty pattern in `GenericValidator.matchRegexp`.** Check the contract before filing an issue. A model raised the question. A defect has yet to be established.
- **Review the ISIN change once.** Rehearsal PR #1 and official [PR #8](https://github.com/Farhan7-tech/commons-validator/pull/8) write the same test path. Do not merge both.

## Engineering limits

- Seven work items failed on class names containing `$`. Handle nested and anonymous classes explicitly.
- The Writer's instructions and policy checks disagree. Of 86 rejections, 42 involved license headers and 34 involved reflection.
- The budget left 85 items queued. [Campaign totals](docs/official-campaign.md#outcome) cover processed items only.
- [Windows reproduction](docs/windows-verification.md) rebuilt the verifier with some cached layers. A completely empty Docker host remains untested.
- The current automatic analysis does not import LCOV coverage. A passing gate alone cannot establish test coverage.

## Report navigation

Two shortcuts in the archived Gazette use the HTML section ID in Markdown. On GitHub, use [Full action list](runs/gs-official-20261218/gazette-corrected/gazette.md#full-action-list). The archived files remain unchanged.

## Evidence limits

The agent log covers the full campaign. Live recording ended before Gatekeeper, so the review video uses post-run evidence for that phase. The [campaign ledger](docs/official-campaign.md#cost) includes estimates.

[Original issue history](https://github.com/Farhan7-tech/graveyard-shift/blob/6a41856a96a325ae6fb5ed9f659aa2c2f759d4d9/BLOCKERS.md) · [Owner attestations](README.md#attestations) · [Release checklist](CHECKLIST.md)
