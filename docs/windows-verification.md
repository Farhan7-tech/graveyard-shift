# Windows verification · 20 December 2026

Post-run verification of public main `818fa695d4d0a585721135c1431669cdb27ce70f`. Both commands ran from a fresh checkout after `npm ci`, using Node.js 22.22.2 and Git 2.46.0 on Windows x64. The replay used Docker Desktop 4.43.1 with Linux engine 28.3.0. The drill ran on Windows and overlapped the replay. These are individual wall times.

## Full ISIN replay

```sh
node --import tsx scripts/verify-certificate.ts official-20261218/wi_8a63dc648dc3f429 --expect-id b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4
```

**Exit 0 in 6m 57.86s**, including **4m 19s** to build the verifier from the archive. Both the recorded image and the matching build tag were absent. The pinned Maven base was present and Docker reused two cached steps. A machine with an empty cache remains untested.

| Check | Result | Evidence checked |
|---|---|---|
| INTEGRITY | PASS | Expected ID, all 14 artifact hashes, Markdown rendering and 10 quote locations. The model judgement was not rerun. |
| REPRODUCED | PASS | Only the test file changed. The patched tree matched the final candidate. Two tests passed without errors or skips. |
| EXTERNAL | PASS | The recorded SonarQube OK for fork PR #8 matched the reproduced commit. No live query was made. The certificate ID does not authenticate this external record. |

PIT found 13 mutations in `ISINValidator`. Kills rose from 5 to 12, leaving one survivor. The new tests killed three claimed mutations in `checkCode` and four additional ones, two each in `validate` and `getInstance`.

## Free coordinator drill

`npm run drill` exited 0 in 83.15s on native Windows. The coordinator restarted after each forced interruption.

| Interruption | Assertions passed |
|---|---:|
| After saving a step checkpoint | 19/19 |
| While the verification child was running | 18/18 |
| After creating the Git ref and before checkpointing | 19/19 |
| **Total** | **56/56** |

This summary omits host details and raw logs. See the [public certificate](../certificates/official-20261218/wi_8a63dc648dc3f429/) and [setup instructions](../README.md#setup-and-commands).
