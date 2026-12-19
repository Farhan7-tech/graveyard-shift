# Demo shot list (175 seconds)

A shot list for a video of at most 3 minutes (180 s). The plan below runs 175 s and leaves 5 s of margin.

**There is no footage of the live Gatekeeper phase (2026-12-18, 19:15 to 20:16 UTC) and none of the final 20:16 finish.** The operator's event stream closed itself when the crew phase ended. Do not show, narrate or imply that the Gatekeeper phase was filmed live. Everything about the Gatekeeper in this video comes from artifacts, GitHub, SonarCloud or post-run replays, and each of those shots carries its label on screen. The second "campaign started" clip at 19:15 marks the Gatekeeper phase start. Do not use it as a new campaign or as footage of the Gatekeeper's work.

## Labels

Every shot carries one of these labels on screen, in the corner, for its whole length.

| Label | Meaning |
|---|---|
| LIVE OFFICIAL CAMPAIGN | Recorded while the official campaign `gs-official-20261218` ran (2026-12-18, 12:09 to 19:15 UTC, crew phase only) |
| POST-RUN REPLAY | A replay made after the campaign (2026-12-18 evening, 2026-12-19) |
| SEPARATE RECOVERY DRILL | The autonomous recovery drill of 2026-12-17. Not the official campaign. |
| DEVELOPER-ASSISTED REHEARSAL RECOVERY | A rehearsal recovery on 2026-12-18 that a developer helped with. Not autonomous, not the official campaign. |
| POST-RUN WALKTHROUGH | A screen capture or walk through artifacts made after the campaign. It shows results, not the run. |

## Shots

Recordings are in the recording library `D:\Graveyard-Shift` (outside this repository; the manifest has 133 entries). Pick the exact file from the manifest by folder and milestone before editing. Do not use a clip whose manifest entry is `failed` or `skipped`.

| # | Time | Seconds | What is shown | Exact source | Label |
|---|---|---|---|---|---|
| 1 | 0:00 to 0:12 | 12 | Title card, then the README opening: what the crew does (PIT mutants, Tirion Writer, Docker verifier, Auditor, certificate) and the rule "tests-only diffs". | `README.md` (top, "Pipeline and status" table), screen capture | POST-RUN WALKTHROUGH |
| 2 | 0:12 to 0:30 | 18 | The official campaign starting: the start clip at 12:09 UTC. | Recording library, folder "overnight execution", the official campaign start clip (12:09). The `campaign.started` record at 12:09:18 is in `runs/gs-official-20261218/run.sanitized.jsonl`. | LIVE OFFICIAL CAMPAIGN |
| 3 | 0:30 to 1:00 | 30 | The crew working: Triager, Writer, Verifier and Auditor activity. Use two or three short clips from the crew-phase clips between 12:09 and about 15:09 UTC. Say "excerpts from the first three hours". | Recording library, folders "overnight execution", "Omega agents", "mutation testing", crew-phase clips up to about 15:09 UTC | LIVE OFFICIAL CAMPAIGN |
| 4 | 1:00 to 1:12 | 12 | The crew phase ends at 19:14:56: the budget guard stops new work. Show the clip at 19:15 of the crew phase's completion. Overlay: "Crew phase only. The Gatekeeper phase was not filmed." | Recording library, folder "overnight execution", the 19:15 completion clip. Numbers: `docs/official-campaign.md` ("Timeline"). | LIVE OFFICIAL CAMPAIGN |
| 5 | 1:12 to 1:37 | 25 | What the Gatekeeper produced: the list of fork PRs #2 to #17 (draft, tests-only) and one PR with the SonarQube gate OK. Then the ISSN PR #9 correction: one issue, a corrected head, 0 issues, gate green throughout. Overlay: "Shown from GitHub, SonarCloud and the run log, not from footage". | GitHub fork `Farhan7-tech/commons-validator` pull requests; SonarCloud PR #9; the ISSN events in `runs/gs-official-20261218/run.sanitized.jsonl` (item `wi_de846582fea6bd1b`); `docs/official-campaign.md` ("SonarQube correction example") | POST-RUN WALKTHROUGH |
| 6 | 1:37 to 2:07 | 30 | Replay of the featured certificate from a fresh checkout: the command with `--expect-id`, then INTEGRITY PASS, REPRODUCED PASS, EXTERNAL PASS (67 s run; speed it up and show the clock). Then the corrupted copy failing INTEGRITY. | Recording library, post-run folder, the fresh-checkout replay clip. Artifacts: `certificates/official-20261218/wi_8a63dc648dc3f429/`, `certificates/README.md`. | POST-RUN REPLAY |
| 7 | 2:07 to 2:25 | 18 | The honest numbers: the outcome table (72 kills = 57 final + 15 provisional; 31 changes in 19 files; 16 draft PRs; 3 blocked classes), the 23 of 23 replay table, and the original against the corrected Gazette. | `docs/official-campaign.md` (outcome, replay table, "Original and corrected results"); `runs/gs-official-20261218/gazette-corrected/gazette.html` | POST-RUN WALKTHROUGH |
| 8 | 2:25 to 2:40 | 15 | The autonomous recovery drill: the real crew killed 3 times across 4 starts, 21 passing checks. Say it was a separate drill on 2026-12-17. | Recording library, the crash-recovery drill clips (folder "crash recovery"; confirm in the manifest); `evidence/recovery/2026-12-17T19-43-18-038Z-crew.json` | SEPARATE RECOVERY DRILL |
| 9 | 2:40 to 2:50 | 10 | The rehearsal recoveries: the baseline archive limit fix and the GitHub 403 retry. Say a developer helped, and that this was the rehearsal. | Recording library: `20261218-103534_m01_tirion-baseline-archive-limits-part1_original.mp4` and `20261218-104626_m01_tirion-baseline-archive-limits-part2-ending_original.mp4` (listed in `evidence/rehearsal-recovery/2026-12-18-baseline-archive/05-recordings.txt`). No clip of the GitHub 403 retry is named in the evidence: show `evidence/rehearsal-recovery/2026-12-18-github-permission-retry-and-commit-date/` as a walkthrough instead. | DEVELOPER-ASSISTED REHEARSAL RECOVERY |
| 10 | 2:50 to 2:55 | 5 | Closing card: $48.01 charged of a $51.50 limit on the campaign ledger; 3 classes blocked; the 15 provisional kills stay provisional until an owner-authorized publication. Repository link. | `docs/official-campaign.md` ("Cost", "Limitations") | POST-RUN WALKTHROUGH |

Total: 12 + 18 + 30 + 12 + 25 + 30 + 18 + 15 + 10 + 5 = 175 s.

## Rules for the edit

- Do not show the post-run revalidation as part of the campaign. It is a separate, provisional result with nothing published. If it appears at all, it needs its own label (POST-RUN REPLAY) and the words "provisional, not published".
- Do not say "unattended" or "no human intervention" until the owner has confirmed the statement (`[Owner to confirm]` in the README).
- Do not use a generated commit's date as a time. Generated commits show 2026-12-16 by design.
- Costs are the campaign ledger's. Writer amounts are Tirion's local estimates. They are not invoices.
- Shot 3 uses clips from the first three hours only. Do not suggest they cover the whole night.
- Shots 5 and 6 happened after the campaign. Say so in the voice-over.
- Folder names in the "Exact source" column are the library's folders. If the manifest shows a different file name for a clip, the manifest wins.
