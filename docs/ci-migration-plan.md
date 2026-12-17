# CI migration plan (2026-12-17)

Status: plan, not active.

Goal: SonarQube analysis through GitHub Actions with LCOV coverage, because Automatic Analysis cannot import coverage.

## Steps, in order

1. The user creates a SonarQube token and stores it as the GitHub Actions secret `SONAR_TOKEN` themselves. Never in chat or files.
2. Prepare the workflow on a branch:
   - checkout with full history
   - Node 22, `npm ci`, typecheck, `npm run test:coverage`
   - the official SonarSource scan action, pinned to a full commit SHA
   - organization `farhan7-tech`, project key `Farhan7-tech_graveyard-shift`
   - sources `src` and `scripts`, tests `tests`
   - `sonar.javascript.lcov.reportPaths=coverage/lcov.info`
   - minimal workflow permissions; secrets never exposed to forked PRs
3. Switch Automatic Analysis off in the project settings. Only then merge the workflow: both together make CI analysis fail.
4. Verify the gate and the measured coverage on a PR and on main.
5. Rollback: remove the workflow and switch Automatic Analysis on again.

## Consequences

- The gate's 80% new-code coverage condition becomes active.
- Scripts count as source, so they need coverage or thin logic. The answer is tests, never exclusions.
- Vortex needs a CI analysis plus a paid plan, so it stays out of scope.
