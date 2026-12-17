# Decisions

- **License:** Apache-2.0.
- **Language and runtime:** TypeScript strict, ESM, Node >=22.18.
- **Persistence:** built-in `node:sqlite` instead of a native module (no native build). It is marked experimental in Node 22.
- **Omega version:** pinned at 1.4.2 although 1.5.0 exists.
- **SonarQube:** SonarQube Cloud Automatic Analysis for now, new code period 30 days, built-in "Sonar way" gate unchanged.
- **Served models:** recorded per session (`served_models` in the evidence record, from `usage.session.provider_requests[].served_model`). Measured on 2026-12-17: a session configured for claude-sonnet-5-5 had some "task" lane turns served by claude-haiku-5-5. The Auditor must differ from every model Tirion can route to, so neither claude-sonnet-5-5 nor claude-haiku-5-5; planned Auditor: claude-opus-5-5 via Omega.
- **vite pinned explicitly:** the global npm config on the development PC has `legacy-peer-deps=true`, so npm silently skipped the vite peer dependency of vitest 5 and Node resolved an unrelated old vite from a parent directory, which crashed every test file. vite 8.4.4 is a dev dependency.
- **Writer restrictions:** the Writer runs with `--access manual`, `--prompt-permission-mode fail-on-ask`, `--no-subagents`, `--allow-tool` limited to read_slice, grep, glob, write_file, apply_patch, plus an `Edit(<exact test file>)` allow rule and deny rules in Tirion Local settings.
- **Exit code is not proof:** a Tirion exit code 0 is never proof of work; the diff is checked.
- **Coverage caveat:** Automatic Analysis cannot import coverage, so a green gate does not prove coverage. Migrate later to GitHub Actions with LCOV.
