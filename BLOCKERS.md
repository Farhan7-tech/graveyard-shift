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

## Post-campaign (2026-12-19)
The entries above are history and are not changed.
### Open
- Three classes blocked at the Gatekeeper's certificate reissue (`GenericTypeValidator`, `ValidatorResources`, `routines.DomainValidator`): their 15 kills are provisional. The code is fixed (`c1a6eba`). The post-run revalidation reissued 5 certificates (INTEGRITY PASS, REPRODUCED PASS, EXTERNAL UNAVAILABLE), nothing published. Next step needs an owner decision to publish draft PRs to the fork and a SonarQube OK at the exact heads. The reason the 5 reissued certificates cover 9 of the 15 kills is not explained in the documentation inputs. (Explained on 2026-12-19: see the matching entry under "Closed".)
- The statement of human non-intervention during the official campaign must be confirmed by the owner: [Owner to confirm]. **Resolved 2026-12-19:** confirmed by the owner, with read-only monitoring disclosed (README, "Attestations").
- Merge decision for graveyard-shift PR #2 / the post-run branch, and a fresh SonarQube main analysis after an authorized integration. The main gate is pending until then. **Update 2026-12-19:** PR #3 (`day4-post-run`, contains all of PR #2) is the integration PR; its gate passed at `94b88cb`; the merge awaits the owner's approval.
- Personal e-mail address in commit author metadata (already public in history): owner's decision. **Resolved 2026-12-19:** the owner accepts it; history is not rewritten; new commits use the noreply address.
- The suspected bug (`GenericValidator.matchRegexp` with an empty pattern) is a model's opinion. A person must judge it. It is not a confirmed Apache defect.
- 7 items failed on nested or anonymous class names containing `$`; 85 items were still queued. Not fixed in this pass.
- Writer guidance does not match the policy enforcement: 42 of 86 rejections ended on the license-header rule and 34 on reflection. Not fixed in this pass.
- No footage of the Gatekeeper phase (19:15 to 20:16 UTC) exists; the operator's event stream closed on the crew phase's `campaign.finished`. The video must not imply it.
- Rehearsal draft PR #1 and official PR #8 use the same test path: never merge both.
### Closed
- Gatekeeper per-class files keyed by simple name lost one of two `CreditCardValidator` classes: fixed in `8106ddf`; corrected derivative produced by `scripts/reconstruct-gatekeeper-summary.ts`.
- Gatekeeper recheck refused certificate reissue because unchanged survivors had no outcome: fixed in `c1a6eba`.
- First `postrun-copy` skipped nested `verify-r*` folders: fixed in `485eb0c`.
- Gazette header showed the generation date as the campaign date: fixed on 2026-12-19 (header now shows the run log's first date and "printed <date>").
- The 5 reissued certificates cover 9 of the 15 provisional kills; the other 6 are covered by 3 certificates that already matched the final class heads and were retained (`docs/official-campaign.md`). Explained on 2026-12-19.
- No employer materials were used: confirmed by the owner on 2026-12-19 (README, "Attestations").
- PR #3's SonarQube blockers at `9118369` (2 x S2871, 2 x Web:S7039): fixed in `2eadf23`; gate OK at `94b88cb`.
