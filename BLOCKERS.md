# Blockers and open questions

## Open

- The AWS VPS is not yet confirmed by the owner; nothing has been done on it. VPS capacity is not checked.
- Automatic Analysis cannot import coverage, and Sonar Vortex is not available on the Free plan.
- Omega chat memory warning ("not saved to project memory: write failed") on Windows (2026-12-17). Root cause: `@future-agi/omega-memory` 1.4.2 `FileMemoryStore` takes its file lock by creating a symbolic link; on Windows without Developer Mode or administrator rights that fails with EPERM (stack: withMemoryFileDispatchTurn, FileMemoryStore.flush). Affects Omega chat memory only, not our SQLite checkpoints. No Windows setting was changed.
- The docker-reproducer tests cannot run inside Tirion's sandbox (they make a local git clone); they pass outside it.
- Which gate is "the event gate" is unconfirmed; organizers to be asked.
- Development PC has about 24 GB free disk and 4 GB Docker memory against a plan target of 40 GB and 8 GB.
- Cost of Omega calls is not reported by `omega chat`, so budget accounting for Auditor calls still needs a source.
- Tirion's sandbox on this PC has no registry access; installs are run by the coordinator.

## Closed

- SonarQube analysis of the target fork (2026-12-18): the owner approved; project Farhan7-tech_commons-validator (organization farhan7-tech, Free plan, public, Automatic Analysis, new code "Previous version") was created from https://github.com/Farhan7-tech/commons-validator. First analysis of master at 75d1970 ran 2026-12-18T07:07:50Z. The gate status is NONE (no new code), not a pass. The main gate on this repo is OK at 0a7e78b.
- Recovery drill against the real crew: 20 of 20 checks, `evidence/recovery/2026-12-17T19-43-18-038Z-crew.json`.
- Recovery drill on Linux (fixture items): done in a container, see EXPERIMENTS.md.
- The Triager's "tools unavailable" deferrals: fixed in sess_cf280ad1713c1cc0 and measured in benchmark 2 (0 agent failures).
