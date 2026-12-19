# Demo shot list (175 seconds)

A shot list for a video of at most 3 minutes (180 s). The plan below runs 175 s and leaves 5 s of margin.

**There is no footage of the live Gatekeeper phase (2026-12-18, 19:15 to 20:16 UTC) and none of the final 20:16 finish.** The operator's event stream closed itself when the crew phase ended. Do not show, narrate or imply that the Gatekeeper phase was filmed live. Everything about the Gatekeeper in this video comes from artifacts, GitHub, SonarCloud or post-run replays, and each of those shots carries its label on screen. The second "campaign started" clip at 19:15 marks the Gatekeeper phase start. Do not use it as a new campaign or as footage of the Gatekeeper's work.

## Labels

Every shot carries one of these labels on screen, in the corner, for its whole length.

| Label | Meaning |
|---|---|
| DEVELOPMENT FOOTAGE | Recorded while Tirion wrote the project's code, before the official campaign |
| LIVE OFFICIAL CAMPAIGN | Recorded while the official campaign `gs-official-20261218` ran (2026-12-18, 12:09 to 19:15 UTC, crew phase only) |
| POST-RUN REPLAY | A replay made after the campaign (2026-12-18 evening, 2026-12-19) |
| SEPARATE RECOVERY DRILL | The autonomous recovery drill of 2026-12-17. Not the official campaign. |
| POST-RUN WALKTHROUGH | A screen capture or walk through artifacts made after the campaign. It shows results, not the run. |

## Shots

Recordings are in the private recording library (outside this repository; it has a manifest, and the inventory at 2026-12-19 06:16:52 UTC is in `docs/official-campaign.md`, "Recording inventory"). Pick the exact file from the manifest by folder and milestone before editing. Do not use a clip whose manifest entry is `failed` or `skipped`. Folder names below are the library's folders; if the manifest shows a different file name for a clip, the manifest wins.

| # | Time | Seconds | Content | Exact source | Label |
|---|---|---|---|---|---|
| 1 | 0:00 to 0:12 | 12 | The corrected Gazette and the headline results: 31 accepted changes in 19 test files; 72 verified kills, 57 with exact-head SonarQube approval; 16 tests-only draft PRs; crew 7 h 05 min 38 s. | `runs/gs-official-20261218/gazette-corrected/gazette.html` and `README.md` (results summary under the title), screen capture | POST-RUN WALKTHROUGH |
| 2 | 0:12 to 0:28 | 16 | Authentic Tirion implementation footage: Tirion writing and testing code. | Private recording library, folder "Tirion development" (clips from the Tirion development sessions; sessions are listed in `evidence/tirion-sessions.jsonl`) | DEVELOPMENT FOOTAGE |
| 3 | 0:28 to 0:48 | 20 | Omega orchestration and official crew activity: Triager, Writer, Verifier and Auditor at work. Use short clips from the campaign window only (12:09 to about 15:09 UTC; the recorder kept at most 6 clips per milestone). Say "excerpts from the first three hours". | Private recording library, folders "overnight execution", "Omega agents", "mutation testing", crew-phase clips inside the official campaign window | LIVE OFFICIAL CAMPAIGN |
| 4 | 0:48 to 1:10 | 22 | The official ISIN test (fork PR #8) and the mutation score 38.46% to 92.31% (5 of 13 killed before, 12 of 13 after; +53.85 points; one mutation still survives). If the live certificate clip is used, show it with its own label. | `certificates/official-20261218/wi_8a63dc648dc3f429/` (`certificate.md`, `artifacts/candidate-test.java`), `docs/official-campaign.md` ("Featured certificate"); optional: the certificate replay clip from the private recording library, post-run folders | POST-RUN WALKTHROUGH (the replay clip, if used, POST-RUN REPLAY) |
| 5 | 1:10 to 1:34 | 24 | The separate recovery drill of 2026-12-17: the real crew killed 3 times across 4 starts, 21 passing checks. Say it was a separate drill and not the official campaign. | Private recording library, folder "crash recovery" (confirm the clips in the manifest); `evidence/recovery/2026-12-17T19-43-18-038Z-crew.json` | SEPARATE RECOVERY DRILL |
| 6 | 1:34 to 1:55 | 21 | GitHub draft PRs #2 to #17 (tests-only) and the ISSN PR #9 issue cleanup: one issue, a corrected head, 0 issues, with the SonarQube gate green throughout. Overlay: "Shown from GitHub, SonarCloud and the run log, not from footage". | GitHub fork `Farhan7-tech/commons-validator` pull requests; SonarCloud PR #9; the ISSN events in `runs/gs-official-20261218/run.sanitized.jsonl` (item `wi_de846582fea6bd1b`); `docs/official-campaign.md` ("SonarQube correction example") | POST-RUN WALKTHROUGH |
| 7 | 1:55 to 2:18 | 23 | Certificate replay and integrity checks: the command with `--expect-id`, then INTEGRITY PASS, REPRODUCED PASS, EXTERNAL PASS (67 s from a fresh public clone with the image present; speed it up and show the clock). Then the integrity check on a corrupted copy. The corrupted-copy test has no footage: if it is shown, capture it as a walkthrough and label it so. | Private recording library, post-run folder, the fresh-checkout replay clip. Artifacts: `certificates/official-20261218/wi_8a63dc648dc3f429/`, `certificates/README.md`. | POST-RUN REPLAY (the corrupted-copy part: POST-RUN WALKTHROUGH) |
| 8 | 2:18 to 2:38 | 20 | 23 of 23 final certificates replayed; the provisional classes (3 blocked classes, 15 provisional kills: 5 reissued certificates covering 9 kills, 3 retained covering 6, none published) and the limitations. | `docs/official-campaign.md` ("Certificate replay", "Provisional certificates after the revalidation", "Limitations and pending owner decisions") | POST-RUN WALKTHROUGH |
| 9 | 2:38 to 2:50 | 12 | The integrated main SonarQube gate once it exists, and the campaign ledger cost ($48.01, estimate and provider-reported basis, not an invoice). If main is not yet integrated, show PR #3's gate and say so. | SonarCloud project of this repository (main branch, or PR #3); `docs/official-campaign.md` ("Cost", "SonarQube on graveyard-shift PR #3") | POST-RUN WALKTHROUGH |
| 10 | 2:50 to 2:55 | 5 | Repository and reproducibility call to action: the repository link and the reproducibility boundary (cached 67 s replay; uncached rebuild on an existing daemon; fresh-machine build unverified). | `README.md` ("Reproducibility boundary") | POST-RUN WALKTHROUGH |

Total: 12 + 16 + 20 + 22 + 24 + 21 + 23 + 20 + 12 + 5 = 175 s.

## Rules for the edit

- There is no live Gatekeeper footage. Never present a replay as live.
- The owner has confirmed non-intervention (README, "Attestations"). Say exactly that: no human intervened in the official campaign, while it was observed read-only (the Codex supervisor and the operator's status snapshots and status inquiries). Do not say nobody watched it or that the owner was asleep.
- The ISSN change removed an issue while the gate stayed green. Do not call it a gate transition.
- The corrupted-copy test has no footage. If it is shown, capture it as a walkthrough.
- There is no footage of the replay of the five reissued certificates. The post-run revalidation is a separate, provisional result with nothing published; if it appears, label it POST-RUN REPLAY and say "provisional, not published".
- Do not use a generated commit's date as a time. Generated commits show 2026-12-16 by design.
- Costs are the campaign ledger's. Writer amounts are Tirion's local estimates. They are not invoices.
- Shot 3 uses clips from the campaign window only (first three hours of the crew phase). Do not suggest they cover the whole night.
- Shots 1, 4 and 6 to 10 show things made after the campaign. Say so in the voice-over.
- Refer to the recording library by description. Do not put its local path on screen or in the voice-over.
