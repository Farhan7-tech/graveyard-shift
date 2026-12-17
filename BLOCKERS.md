# Blockers and open questions

- Sonar Vortex is not available on the Free plan.
- Which gate is "the event gate" is unconfirmed; organizers to be asked.
- Omega chat memory warning ("not saved to project memory: write failed") on Windows (2026-12-17). Status: understood, not blocking. Root cause: `@future-agi/omega-memory` 1.4.2 `FileMemoryStore` takes its file lock by creating a symbolic link; on Windows without Developer Mode or administrator rights that fails with EPERM (stack: withMemoryFileDispatchTurn, FileMemoryStore.flush). Reproduced by calling the store directly, inside and outside AppData. Affects chat memory only; our recovery uses the SQLite ledger. No Windows setting was changed.
- Recovery drill: Linux container done (2026-12-17, see EXPERIMENTS.md); the AWS VPS is not checked yet. VPS capacity not checked yet.
- Development PC has about 24 GB free disk and 4 GB Docker memory against a plan target of 40 GB and 8 GB.
- Cost of Omega calls is not reported by `omega chat`, so budget accounting for Auditor calls still needs a source.
- Tirion's sandbox on this PC has no registry access; installs are run by the coordinator.
