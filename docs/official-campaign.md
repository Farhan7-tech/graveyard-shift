# Official campaign gs-official-20261218

This page records what the official campaign measured and what was checked afterwards. Every number comes from the campaign's own ledgers and run log, from replays made after the campaign, or from Console figures the owner verified. Where a number is an estimate, it says so. Nothing here is an invoice.

State name `official-20261218`. Deployed crew revision `79e03837139e83de38bfe1f1e893b232a72509c7`. Target: our fork `Farhan7-tech/commons-validator`, base commit `75d197070fe8e640b02518065ca4d2ee997df575`. Nothing was opened against upstream Apache.

## Timeline (UTC, 2026-12-18)

| Time | Event | Source |
|---|---|---|
| 12:09:18 | `campaign.started` | run log |
| 19:14:56 | Crew run finished. It stopped admitting work because the remaining budget ($3.6538) could not cover the worst case of one item ($2.75) plus the finishing reserve ($1.00). Limit $51.50. Crew span 7 h 05 min 38 s. | run log |
| 19:15:03 | Gatekeeper phase starts (a planned second coordinator run) | run log |
| 19:47:53 to 19:51:42 | ISSNValidator, fork PR #9: first head, one correction round, new head (see below) | run log |
| 20:16:48 | Gatekeeper phase ends with exit code 1: the three blocked classes | run log |
| 20:16:55 | Original Gazette written. Total 8 h 07 min 30 s. | run log |
| 20:21:29 to 20:59:31 | Replay of 22 final certificates (first batch) | replay log (private) |
| 21:00:09 to 21:01:16 | Replay of the 23rd final certificate (PR #2) | replay log (private) |
| 21:03 onward | Post-campaign Tirion sessions: fixes, corrected summary, revalidation tooling | `evidence/tirion-sessions.jsonl` |
| 23:39:02 | ISSN PR #9 SonarQube issue lookup | see below |

Process facts: systemd `NRestarts=0`. Crash recoveries 0. Manual restarts 0. One planned phase transition (crew run to Gatekeeper run).

The raw run log has 19,170 records and stays private (sha256 `ea559cd378b76c3672e0eb87fd8670e7b79ce7dfede580b0cd9a63e270b1fd2b`). The sanitized copy `runs/gs-official-20261218/run.sanitized.jsonl` has the same 19,170 records, with 6 home-path replacements and no credential-like strings found (sha256 `2ae73be2c045fcea0f8ed6b89831f8c1bef21b484e3e449ba20b1b455ca1d51b`).

## Outcome

| Measure | Value |
|---|---|
| Planned clusters | 299 |
| Dispositions | 207: 31 accepted, 86 rejected, 39 deferred, 33 held uncertain, 11 held unsupported, 6 already killed (auto-skipped), 1 suspected bug |
| Failed items | 7, all on nested or anonymous class names containing `$` (a deterministic input error) |
| Still queued when the crew stopped | 85 |
| Distinct mutations newly killed | 72 = 57 covered by the 23 final certificates + 15 covered only by 8 provisional certificates |
| Accepted changes | 31 in 19 distinct test files, 19 classes |
| Draft PRs on the fork | 16 (#2 to #17), all tests-only (one test file each, zero deletions) |
| SonarQube gate | OK at the exact head for all 16. A fresh lookup on 2026-12-18 confirmed that the analysed sha equals the GitHub head for all 17 fork PRs (the 16 plus rehearsal PR #1). |
| Blocked classes | 3: `GenericTypeValidator` (2 kills), `ValidatorResources` (8), `routines.DomainValidator` (5) |
| Pull requests on upstream Apache | 0 |
| Suspected bug | 1: `GenericValidator.matchRegexp` with an empty pattern. This is a model's opinion. A person must judge it. It is not a confirmed Apache defect. |

Of the 86 rejections, 42 ended on the license-header rule and 34 on reflection (counted in the Codex supervisor audit). The Writer's guidance and the policy enforcement do not match on these rules. This is a known follow-up and was not fixed in this pass.

### The three blocked classes

The Gatekeeper exited with code 1 because of three blockers. Root cause: the recheck verified only the killed mutations, so an unchanged survivor of an item's original cluster had no outcome. The certificate check (correctly) refused to reissue. The fix is in commit `c1a6eba`. Their 15 kills are covered only by provisional certificates. Provisional means no SonarQube result at the exact final head is recorded.

## Original and corrected results

The campaign's original Gazette and Gatekeeper summary are preserved unchanged with the campaign state (privately held). The repository holds only the corrected derivative, under `runs/gs-official-20261218/gazette-corrected/`.

| Statement | Original Gazette | Corrected edition |
|---|---|---|
| Classes passing the gate | "15 of 18 classes" | 16 of 19 |
| Restarts | "1 restart" | 1 phase transition, 0 crash recoveries, 0 restarts |
| Accepted work | "31 accepted tests ... files" | 31 changes in 19 files |
| Kills | not split by certificate state | 72 = 57 + 15 |

Why the original differed:

- **18 classes instead of 19.** Two classes share the simple name `CreditCardValidator`: the root-package one (fork PR #2) and `routines.CreditCardValidator` (PR #6). The Gatekeeper's per-class state file was keyed by simple name, so one record overwrote the other. The record lost was PR #2, which passes. That is consistent with 15 of 18 against 16 of 19. Fixed in commit `8106ddf` (full class names as keys).
- **"1 restart".** The planned transition from the crew run to the Gatekeeper run was counted as a restart. The Gazette now tells phase transitions, crash recoveries and manual restarts apart.
- **"31 accepted tests ... files".** The wording mixed changes and files. The corrected edition states 31 changes in 19 distinct test files.

How the corrected derivative was made: `scripts/reconstruct-gatekeeper-summary.ts` rebuilt the summary from the campaign state, with no network and no model. Result: 19 classes, 16 passing, 31 current certificates and 8 superseded certificates, 0 discrepancies against the state, and 1 inferred value (PR #2's URL, taken from the fork's URL pattern). The corrected Gazette was generated with `gazette --gatekeeper-summary`. It is labelled as a derivative. It does not replace the original.

The 31 current certificates are the 23 final ones and the 8 current provisional ones.

## Certificate replay: 23 of 23 final certificates

After the campaign, with no model calls, each final certificate was replayed with `scripts/verify-certificate.ts <dir> --expect-id <full id>` at crew revision `79e0383`.

- INTEGRITY: sha256 of the certificate body and of every archived artifact.
- REPRODUCED: rebuild and rerun in the isolated Docker verifier; PIT statuses reproduced.
- EXTERNAL: the SonarQube block recorded at publication, checked against the reproduced commit.

Result: 23 INTEGRITY PASS, 23 REPRODUCED PASS, 23 EXTERNAL PASS; 0 failed, 0 missing, 0 unchecked. Kills covered: 57 (46 claimed + 11 additional). Each row also had a recorded SonarQube OK at its head and a fresh SonarCloud lookup (gate OK, analysed head equal to the published head). "Recorded" and "fresh" are different checks. The replay logs stay private. The `certificate.json` sha256 of each current certificate is in `runs/gs-official-20261218/certificates.manifest.json`.

| # | PR | Class | Method | Kills (claimed + additional) | Certificate id | Published head | Replay time |
|---|---|---|---|---|---|---|---|
| 1 | [#2](https://github.com/Farhan7-tech/commons-validator/pull/2) | `org.apache.commons.validator.CreditCardValidator` | `isValid` | 1 + 0 | `0b8619d5f63c81c997882b04f55781b07d1e38fdbcd0b5a1660d9728267fce68` | `85ca1f4a698691840b6d3262724c83dace4aad5a` | 67 s |
| 2 | [#3](https://github.com/Farhan7-tech/commons-validator/pull/3) | `org.apache.commons.validator.GenericValidator` | `maxValue` | 3 + 0 | `2fbf7a460c2ea6c3f490540a37cb99d17f0c79f9727eff168128e68fa7c24ab5` | `0ff4b3f54fb4054170ab73b78594145c1c6dbbb0` | 117 s |
| 3 | [#3](https://github.com/Farhan7-tech/commons-validator/pull/3) | `org.apache.commons.validator.GenericValidator` | `isCreditCard` | 2 + 0 | `44356518749d901b272b01fcd96eb102f5591617db65c06541823c276c65ef60` | `0ff4b3f54fb4054170ab73b78594145c1c6dbbb0` | 115 s |
| 4 | [#3](https://github.com/Farhan7-tech/commons-validator/pull/3) | `org.apache.commons.validator.GenericValidator` | `isInRange` | 5 + 0 | `69a572676eb57eb18f3447161970706c61d27e5b6a5db83220b8df6f5fb98370` | `0ff4b3f54fb4054170ab73b78594145c1c6dbbb0` | 117 s |
| 5 | [#3](https://github.com/Farhan7-tech/commons-validator/pull/3) | `org.apache.commons.validator.GenericValidator` | `minValue` | 3 + 0 | `9aa1562df3d695d90d07ee61cac199fda6899c31d88b4afe82f5554bb6289831` | `0ff4b3f54fb4054170ab73b78594145c1c6dbbb0` | 116 s |
| 6 | [#3](https://github.com/Farhan7-tech/commons-validator/pull/3) | `org.apache.commons.validator.GenericValidator` | `minValue` | 3 + 0 | `fa8a6ee61ceee5a78903154b4fe6f3d4f5ee947255b2e41cb26704e84cc1023e` | `0ff4b3f54fb4054170ab73b78594145c1c6dbbb0` | 118 s |
| 7 | [#4](https://github.com/Farhan7-tech/commons-validator/pull/4) | `org.apache.commons.validator.routines.BigDecimalValidator` | `isNextToSymbol` | 6 + 2 | `01247567d77cf2a2523eea4d607b8d15b1150598acce1b5815e1c087b7e2a8b5` | `911b4641ea7401f7187e18661624129e76bfd542` | 191 s |
| 8 | [#4](https://github.com/Farhan7-tech/commons-validator/pull/4) | `org.apache.commons.validator.routines.BigDecimalValidator` | `minValue` | 2 + 0 | `4846ef85d318d6228df3859c0f117f1319c1c5ec8314a93174e01a184aaca453` | `911b4641ea7401f7187e18661624129e76bfd542` | 190 s |
| 9 | [#5](https://github.com/Farhan7-tech/commons-validator/pull/5) | `org.apache.commons.validator.routines.CodeValidator` | `validate` | 1 + 0 | `692e00fa62feb9a7fc692305e1c2714195afbcc0495ca77f518ad92983b40c98` | `d91bf56aac008b4d5bcf1b7660ff6108afcae656` | 70 s |
| 10 | [#6](https://github.com/Farhan7-tech/commons-validator/pull/6) | `org.apache.commons.validator.routines.CreditCardValidator` | `<init>` | 1 + 0 | `020050f360041578e251895823d367b0618db69315f7e66e48652631a5270a1e` | `deb84546ceab6ccc8c49468142b45483fda97102` | 69 s |
| 11 | [#7](https://github.com/Farhan7-tech/commons-validator/pull/7) | `org.apache.commons.validator.routines.IBANValidator` | `setValidator` | 2 + 0 | `0633a4d9ec8d330c15d82f660c83d8b4958587247c5a001d3f42afdfc7da73a6` | `b9686684f831cfc87a282dd60d93a194f2e624a5` | 88 s |
| 12 | [#7](https://github.com/Farhan7-tech/commons-validator/pull/7) | `org.apache.commons.validator.routines.IBANValidator` | `setValidator` | 1 + 0 | `94cfa1a15b2f931ad8559bf575f90e5ce67b1eb981e8ed92fbef3976d6818474` | `b9686684f831cfc87a282dd60d93a194f2e624a5` | 87 s |
| 13 | [#8](https://github.com/Farhan7-tech/commons-validator/pull/8) | `org.apache.commons.validator.routines.ISINValidator` | `checkCode` | 3 + 4 | `b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4` | `8f79e45f05f9b556fd89c5ae1f08a808b84ff6b5` | 68 s |
| 14 | [#9](https://github.com/Farhan7-tech/commons-validator/pull/9) | `org.apache.commons.validator.routines.ISSNValidator` | `extractFromEAN13` | 1 + 1 | `db4588388b130f7f26037f961a7e3c6f23ec839e8a551652e567e50d366de4b5` | `60f191ecfab35ebfd115ca2199b9f2afb501b089` | 66 s |
| 15 | [#10](https://github.com/Farhan7-tech/commons-validator/pull/10) | `org.apache.commons.validator.routines.InetAddressValidator` | `isValidInet6Address` | 4 + 2 | `3fef43e263bc86e685c9fbd591ae086a999076c50dbec44b0a28eb473d025786` | `45e547691d3f8b16d02d2c92f14e8d4044a9f757` | 98 s |
| 16 | [#11](https://github.com/Farhan7-tech/commons-validator/pull/11) | `org.apache.commons.validator.routines.PercentValidator` | `parse` | 1 + 0 | `8a5c554e606701fb22d3d30aa2de865c0c4ceed8390bfa8633fa9bf946b31d6a` | `3a80f225fa91d3d034eb8754e82f980daccdd7b9` | 100 s |
| 17 | [#12](https://github.com/Farhan7-tech/commons-validator/pull/12) | `org.apache.commons.validator.routines.RegexValidator` | `toCompileFlags` | 1 + 0 | `fdb915f0f7b1f89c1677fc64a17dcbcff4226fb228a6d8b83cc7c922b865e037` | `1c6430f0c2ad5f214ee603f356a382507cad39db` | 84 s |
| 18 | [#13](https://github.com/Farhan7-tech/commons-validator/pull/13) | `org.apache.commons.validator.routines.UrlValidator` | `<init>` | 1 + 1 | `87eb9f30470da1cbb38d70f298edfaf543be9a3896c8fa6f0ed704b416327d76` | `85816d1c6709d999d71ddc0fcfcd29f6b9e8fca1` | 147 s |
| 19 | [#13](https://github.com/Farhan7-tech/commons-validator/pull/13) | `org.apache.commons.validator.routines.UrlValidator` | `isValid` | 1 + 1 | `b769ce2676087cc2074aff22dc5174cb50f722decb0addfe5014ac2aff800f55` | `85816d1c6709d999d71ddc0fcfcd29f6b9e8fca1` | 147 s |
| 20 | [#14](https://github.com/Farhan7-tech/commons-validator/pull/14) | `org.apache.commons.validator.routines.checkdigit.CASNumberCheckDigit` | `isValid` | 1 + 0 | `79c2763df7c75bc7741782099ab2cf0b0e5f26eae052022721b102187be933d3` | `47b6a96a166ca74c1301b798aa520f55a3e3b9de` | 65 s |
| 21 | [#15](https://github.com/Farhan7-tech/commons-validator/pull/15) | `org.apache.commons.validator.routines.checkdigit.ECNumberCheckDigit` | `isValid` | 1 + 0 | `0ddec34229c716dac074312b1944397d71218dcf3cc605428d5e18cdd3d7b284` | `17a30fb2b7254a4cf5d608c8c3eb24572eac3a33` | 66 s |
| 22 | [#16](https://github.com/Farhan7-tech/commons-validator/pull/16) | `org.apache.commons.validator.routines.checkdigit.IBANCheckDigit` | `calculateModulus` | 1 + 0 | `5b0f7c77b5d34741248d6709e5a08f001883f8b30aecdcc9f49379c23904c86e` | `f5419aec645a07e5f01e4e7bf012170b8a906dc0` | 94 s |
| 23 | [#17](https://github.com/Farhan7-tech/commons-validator/pull/17) | `org.apache.commons.validator.routines.checkdigit.SedolCheckDigit` | `toInt` | 1 + 0 | `1b25c742447ddda9851a9ed02dd303781ac2f08383469fdbfe2f0eb16855a492` | `36163bbb5a80b1f6aa1f6fb6db069be317e832d3` | 69 s |

All 23 rows: INTEGRITY PASS, REPRODUCED PASS, EXTERNAL PASS, replay exit code 0.

### Why 21, 22 and 23 appeared

- **23 is the true number of final certificates.** It comes from `certificate.json` (`provisional: false`) and the register.
- **22.** The first batch queued 22 because it read the Gatekeeper's per-class files. In them the simple-name collision had overwritten the root-package `CreditCardValidator` (PR #2) with `routines.CreditCardValidator` (PR #6). The omitted root-package certificate, PR #2 (id `0b8619d5...`), was identified and replayed separately against the original crew revision `79e0383` (2026-12-18 21:00:09Z to 21:01:16Z), from a byte-identical copy in a separate work root. The class-identity defect was repaired afterwards (commit `8106ddf`).
- **21.** An operator progress message said "21". That was a miscount. No list of 21 existed.

### Not replayed, by design

The 8 current provisional certificates (15 kills; `DomainValidator`, `GenericTypeValidator`, `ValidatorResources`: their Gatekeeper reissue failed closed) and the 8 superseded provisional certificates (history) were not replayed. On 2026-12-18 all 39 certificate directories passed INTEGRITY with `--integrity-only`. Integrity is not reproduction.

The 8 superseded certificates were replaced by these final ones (from the `certificate.reissued` events in the run log):

| Superseded | Current |
|---|---|
| `f1003192a13e242a7bc25d4ebef4040072c288fc52b6269a01b802129c498062` | `44356518749d901b272b01fcd96eb102f5591617db65c06541823c276c65ef60` |
| `fc55a4daa8688828d6b077266bc18ff74aff01052c132d53ea96c87c0780ad85` | `69a572676eb57eb18f3447161970706c61d27e5b6a5db83220b8df6f5fb98370` |
| `c9b5dfd70c9b1200b306ba02295ce9c4bfd66e40e3ce2bf0f92c5bda72814f24` | `2fbf7a460c2ea6c3f490540a37cb99d17f0c79f9727eff168128e68fa7c24ab5` |
| `d6d03fc844b1eee2b6f6ee528e389bb5dce4d5f95479e24c0b3cc620cd14707d` | `9aa1562df3d695d90d07ee61cac199fda6899c31d88b4afe82f5554bb6289831` |
| `dc787048c80b7d3cf9193b3c64fbf42463a6a144e1281c971e95eb6795623970` | `01247567d77cf2a2523eea4d607b8d15b1150598acce1b5815e1c087b7e2a8b5` |
| `7a61e255cddd5185877af17153d768e1c9903c367ec252a115ebfdbcfcef31bb` | `94cfa1a15b2f931ad8559bf575f90e5ce67b1eb981e8ed92fbef3976d6818474` |
| `b99c23ae4322dd2c59543260fe617d89969efe69466ed963d7322004aefc5fae` | `db4588388b130f7f26037f961a7e3c6f23ec839e8a551652e567e50d366de4b5` |
| `f61ea78c8846613e7f3b1eee8fa8043c614fe6780589d80592297a1dc639381c` | `87eb9f30470da1cbb38d70f298edfaf543be9a3896c8fa6f0ed704b416327d76` |

### Public example and tamper check

The public example is `certificates/official-20261218/wi_8a63dc648dc3f429` (`routines.ISINValidator#checkCode`, fork PR #8, id `b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4`, 3 claimed + 4 additional kills). From a fresh public clone (repository head `d71f954`) with no credentials in the environment:

```
npx tsx scripts/verify-certificate.ts official-20261218/wi_8a63dc648dc3f429 --expect-id b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4
```

INTEGRITY PASS, REPRODUCED PASS, EXTERNAL PASS, exit 0, in 67 s (setup 4 s). The verifier image already existed on that host and was reused (`sha256:cbe2972f3778ab91459f9c653e70f31e3d7fbfbeb3d32e51346779af46a4ad4c`). On a new machine the image is built once from the archived Dockerfile and needs the network once; that path was not timed. For reference, building the campaign's verifier image took 111 s on a 4 vCPU host. The replay output states that the final candidate commit was verified by REPRODUCED (its tree equals base plus the archived patch).

A deliberately corrupted throwaway copy (one byte appended to `artifacts/candidate-test.java`) fails INTEGRITY. REPRODUCED is not run. Exit code 1.

## Post-run revalidation (separate, provisional)

This is **not part of the official campaign**. It is a separate result made after it, and it stays provisional.

- **What:** `gatekeeper --revalidate-class` for the three blocked classes, in an isolated copy of the state (`scripts/postrun-copy.ts`, marker `POST-RUN-COPY.json`), with the fixed code (`87a99e1`), with no API key and no GitHub token in the environment.
- **How long:** 451 s. All verify phases ran fresh (0 reused).
- **Result:** 5 certificates reissued at the exact final class heads: `GenericTypeValidator` `5bdb36ea`, `ValidatorResources` `25a2419d`, `routines.DomainValidator` `19fa7321` (short heads, as recorded).
- **Not done:** nothing was pushed, no PR was opened, no SonarQube analysis was made, no model was called. The original state's tree hash was identical before and after (`d5535b02...`).

Replay of the 5 reissued certificates (no model):

| Certificate directory | Certificate id | Class | Kills (claimed + additional) | INTEGRITY / REPRODUCED / EXTERNAL | Exit, time |
|---|---|---|---|---|---|
| `wi_8fd6ccb933f0497b-5bdb36ea` | `1cb1243693b148340b8e318a8089ac21da5c4ab65b6e4abfc1f2aabd3276eaba` | `GenericTypeValidator` | 1 + 0 | PASS / PASS / UNAVAILABLE | 0, 77 s |
| `wi_90fafefe4dfc5c51-25a2419d` | `321c9ab86be64cfe44235f9875d9594f638c940238dd8667a391338ba281bfd0` | `ValidatorResources` | 3 + 0 | PASS / PASS / UNAVAILABLE | 0, 109 s |
| `wi_2813c8f94020f36e-25a2419d` | `902c327658f35d478c4a8d68a7a59a223a4fe44ef99c5c0d06bddbd975aa83dd` | `ValidatorResources` | 1 + 0 | PASS / PASS / UNAVAILABLE | 0, 106 s |
| `wi_04236248760c52c8-19fa7321` | `0c7b17c9e0cbfeace7e432deb52235bdaa8a892905de4624c6d61904dbdb6e31` | `routines.DomainValidator` | 2 + 1 | PASS / PASS / UNAVAILABLE | 0, 130 s |
| `wi_1c8943ee9c1b14cc-19fa7321` | `cbc0af24af6635d1d283bc7c5aa4067ebd6cd61f4aafdf6b520a901056527b60` | `routines.DomainValidator` | 1 + 0 | PASS / PASS / UNAVAILABLE | 0, 129 s |

EXTERNAL is UNAVAILABLE because these heads were never published, so no SonarQube result exists for them. That is why they are provisional. The 15 kills of the three classes stay provisional until an owner-authorized publication to the fork and a SonarQube OK at the exact head exist. That has not happened.

### Provisional certificates after the revalidation

Five certificates covering nine kills were reissued at the final class heads. Three existing certificates covering six kills already matched those heads and were retained. All 15 kills remain provisional pending external publication and exact-head SonarQube approval.

| Class | Original provisional kills | Reissued certificates | Reissued kills | Retained kills |
|---|---:|---:|---:|---:|
| `GenericTypeValidator` | 2 | 1 | 1 | 1 |
| `ValidatorResources` | 8 | 2 | 4 | 4 |
| `routines.DomainValidator` | 5 | 2 | 4 | 1 |
| Total | 15 | 5 | 9 | 6 |

Original id to post-run id (kills, disposition; short ids):

- `7cbeda44` to `1cb12436` (1, reissued)
- `a68c9967` retained (1)
- `eef2ca13` to `321c9ab8` (3, reissued)
- `dd8fd69e` to `902c3276` (1, reissued)
- `5c63bb9a` retained (4)
- `94aa248c` to `0c7b17c9` (3, reissued)
- `2fac2bf6` to `cbc0af24` (1, reissued)
- `3b29eb67` retained (1)

The five reissued certificates: INTEGRITY PASS, REPRODUCED PASS, EXTERNAL UNAVAILABLE. A separate new replay of the three retained certificates has not been run.

The frozen official campaign keeps 39 archives and 8 superseded ids. Including the isolated post-run evidence there are 44 historical ids, 13 superseded and 31 current in the revalidated view.

A known defect was found and fixed after this run: the first `postrun-copy` skipped the nested `verify-r*` folders (it copied 4,879 of the 16,252 files outside top-level `verify-*`; 11,771 of those are under nested `verify-r*`). It is fixed in `485eb0c`. The revalidation ran every phase fresh, so its results do not depend on the missing files.

## SonarQube correction example: ISSNValidator, fork PR #9

This is an issue cleanup, not a gate transition. The gate was OK before and after.

| Step | Head | Gate | Open issues |
|---|---|---|---|
| First head, PR opened 19:47:58Z | `cdeacaca21249245e94a9befdce7dd92c32242db` | OK | 1 (`java:S5778`, MAJOR, "May throw a runtime exception", test file line 32) |
| Decision at 19:49:00Z | | | `next: correct` |
| Tirion corrects the test (19:49:11Z, $0.063681, local estimate); the Auditor re-audits (19:51:06Z, $0.096188, provider-reported): SUPPORTED | | | |
| New head, pushed 19:51:10Z | `60f191ecfab35ebfd115ca2199b9f2afb501b089` | OK | 0 |

SonarCloud shows the issue FIXED (status CLOSED) at 19:51:17Z. The correction round cost $0.159869 in total, and it is the Gatekeeper's one correction round in the campaign ledger. The certificate was reissued (`b99c23ae...` to `db4588388b130f7f26037f961a7e3c6f23ec839e8a551652e567e50d366de4b5`) and the class finished with `sonar: OK` at 19:51:42Z.

SonarCloud dates the issue's creation 2026-12-16 because generated commits carry the base commit's date (see "Commit dates" in the README). The events above are in `runs/gs-official-20261218/run.sanitized.jsonl` (item `wi_de846582fea6bd1b`). The issue lookup was made on 2026-12-18 at 23:39:02Z.

### Featured certificate: ISINValidator, fork PR #8

The featured certificate is `routines.ISINValidator#checkCode` (id `b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4`, head `8f79e45f05f9b556fd89c5ae1f08a808b84ff6b5`): 3 claimed and 4 additional kills, final, replayed in 68 s in the batch and in 67 s from a fresh clone. It is the one certificate in the repository (`certificates/official-20261218/`).

Official ISIN example (fork PR #8, certificate `b79094ba...`): class `routines.ISINValidator`, 13 mutations. Before: 5 killed, 8 survived (38.46%). After: 12 killed, 1 survived (92.31%), +53.85 points. 7 mutations are newly killed by the generated test (3 claimed + 4 additional). The generated test class adds two JUnit tests. One mutation still survives. Keep this apart from rehearsal PR #1 (6 kills, 5/13 to 11/13, 84.62%) and from any library-wide figure. Its test file path is the same as the rehearsal PR #1's (`ISINValidatorGraveyardTest.java`). Never merge both.

## Cost

All amounts in US dollars. **Writer and Tirion amounts are Tirion's local estimates. Triager and Auditor amounts are provider-reported. None of them is an invoice.**

### Campaign ledger (official campaign)

| Agent | Amount | Basis |
|---|---|---|
| Triager | $12.273448 | provider-reported |
| Auditor | $11.7659998 | provider-reported |
| Writer | $23.966624 | Tirion local estimates |
| **Total** | **$48.0060718** | 629 calls, 0 unknown, 0 overshoot; limit $51.50 |

The total includes the Gatekeeper's one correction round ($0.159869). Unit costs derived from the ledger: $0.67 per verified mutation (72), $1.55 per accepted change (31), $0.84 per externally certified kill (57), $3.00 per draft PR (16).

Owner-verified Console figures on 2026-12-19: the dedicated Graveyard-Shift workspace shows $48.55 of its $50 limit; the Default workspace shows $88.74; the organization shows $177.92 of $1,000. The campaign ledger alone is $48.01. The difference to the Graveyard-Shift workspace's $48.55 is reconciled below: that workspace also carries the VPS rehearsals and the VPS Tirion probe.

### Expenditure snapshot, 2026-12-19 (after the release documentation session R2)

This is a dated snapshot of estimates, not invoices. It replaces the earlier partial totals ($82.95 before the campaign, about $138.08 with the post-run sessions listed then, and $140.2717228 before R2). No paid session ran after R2; the final release documentation corrections were made without a model call.

| Component | Amount | Basis |
|---|---:|---|
| Tirion development before the campaign (54 sessions) | $75.834362 | Tirion local estimates (raw micro-dollars) |
| Windows Tirion smoke probe, 2026-12-17 (not in the earlier $82.95) | $0.05 | displayed by Tirion, rounded |
| Windows crew ledgers (bench-1, bench-2, drill-crew-1, run-isin-1) | $5.5792592 | crew ledgers (Triager/Auditor provider-reported, Writer Tirion estimate) |
| VPS rehearsal ledgers (rehearsal-isin-2, -3) | $0.5097628 | crew ledgers |
| VPS Tirion probe | $0.03 | displayed by Tirion, rounded |
| Claude CLI probe allowance | $1.00 | allowance, not measured |
| **Pre-campaign subtotal** | **$83.0033840** | the rows above |
| Official campaign ledger | $48.0060718 | Triager $12.273448 + Auditor $11.7659998 provider-reported; Writer $23.966624 Tirion estimate |
| Post-run Tirion sessions (10) | $8.306645 | Tirion local estimates |
| Release code session R1 (`sess_3295f82b97007918`) | $0.955622 | Tirion local estimate |
| Release documentation session R2 (`sess_cd60a8669f485902`) | $0.456977 | Tirion local estimate |
| **Total** | **$140.7286998** | |

Notes:

- The approved cumulative project ceiling is $150. Against the recorded estimate the remaining capacity is $9.2713002.
- The dedicated Graveyard-Shift workspace is reconciled: official campaign $48.0060718 + VPS rehearsals $0.5097628 + VPS Tirion probe $0.03 = $48.5458346, which rounds to the Console's $48.55.
- Unresolved: the Console's Default workspace total ($88.74, read by the owner on 2026-12-19) exceeds the project costs identified for that workspace by about $6.28 to $7.28 (depending on whether the $1.00 allowance is counted). Its invoice-level composition is not verified. If all of it were project spend, the total would be about $147.01, or about $148.01 with a separate $1.00 contingency.
- Conservative remaining capacity: about $1.99. No further paid work is planned.

## Recording inventory

Snapshot of 2026-12-19 06:57:51 UTC. The recordings are kept in the private recording library, outside this repository, with a manifest. The inventory changes as clips are added; this is a dated snapshot, not a final count.

The manifest has 143 entries: 139 validated, 3 skipped, 1 failed; 0 validated files are missing. Validated clips by folder: Tirion development 31, Omega agents 23, SonarQube 9, mutation testing 13, automated repairs 41, crash recovery 8, overnight execution 13, self-test 1. Labels: original 114, rerun 3, test 22. 37 validated clips fall in the official campaign window; 27 were recorded after it.

**Official campaign footage:**

- the start clip (12:09 UTC);
- crew-phase clips until about 15:09 UTC (the recorder keeps at most 6 clips per milestone);
- a clip at 19:15 of the crew phase's completion.

**There is no footage of the Gatekeeper phase (19:15 to 20:16 UTC) and none of the final 20:16 finish.** There is also no footage of the corrupted-copy test or of the replay of the five reissued certificates. The operator's event stream closed itself on the crew phase's `campaign.finished`. A second "campaign started" clip at 19:15 marks the start of the Gatekeeper phase. It is not a new campaign, and it is not footage of the Gatekeeper's work.

**Post-run footage** (labelled original): the certificate replay batch, the PR #2 replay, the Tirion repair sessions, the post-run revalidation and the fresh-checkout replay. One Tirion session (Gazette accuracy, `sess_97eb01f496d90bde`) and the replay of the 5 revalidated certificates ran without video. The Gazette-accuracy session's own record says the recorder was busy with the VPS revalidation.

`docs/demo-shot-list.md` says which footage may be used for what.

## Evidence index

Every file below is in this repository unless the row says it is privately held. "Establishes" says what the file shows and, where it matters, what it does not.

### `runs/gs-official-20261218/`

| File | Establishes |
|---|---|
| `run.sanitized.jsonl` | The official campaign's run log, 19,170 records, with 6 home-path replacements. Shows timings, costs, decisions, effects (branches, pushes, PRs) and certificate events. It is a sanitized copy, not the raw log. |
| `REDACTIONS.md` | What the sanitizer changed: input and output sha256, record counts, the rules and their replacement counts. The raw log was not modified. |
| `certificates.manifest.json` | Id, class, method, final candidate commit, kill keys, artifact count and size, `certificate.json` sha256, supersession and recorded external result of each certificate directory of the campaign. It identifies the privately held directories. |
| `gazette-corrected/gazette.html` | The corrected Gazette edition (derivative; see "Original and corrected results"). |
| `gazette-corrected/gazette.md` | The same edition in Markdown. |

### `certificates/official-20261218/wi_8a63dc648dc3f429/` (ISINValidator#checkCode, PR #8)

| File | Establishes |
|---|---|
| `certificate.json` | The certificate body whose hash is the certificate id. The external block is recorded text, not authenticated by the id. |
| `certificate.md` | The certificate in readable form: claimed and additional kills, remaining mutations, runs, what it does and does not show. |
| `artifacts/candidate-test.java` | The test file that was added. |
| `artifacts/candidate.patch` | The patch from the base commit to the final candidate commit. Replay checks that the candidate tree equals base plus this patch. |
| `artifacts/Dockerfile` | The verifier image's Dockerfile, used to rebuild the image. |
| `artifacts/job.sh` | The job script the verifier container ran. |
| `artifacts/verification-pit.xml` | The PIT report of the verification run. |
| `artifacts/baseline-class.json` | The baseline mutation statuses of the class, against which replay compares. |
| `artifacts/audit.json` | The Auditor's verdict. It is a model's judgement, labelled so. |
| `artifacts/sources/source-1.txt`, `source-2.txt`, `source-3.txt` | The source excerpts the audit quotes (see `NOTICE` and `certificate.json` for licences and URLs). |
| `artifacts/surefire/original-1.txt`, `original-2.txt`, `original-3.txt`, `suite.txt` | Test results of the three original runs and of the full suite. |

### `evidence/rehearsal-recovery/` (developer-assisted; separate from the official campaign)

`2026-12-18-baseline-archive/`: the rehearsal campaign `rehearsal-isin-1` failed at 10:34 UTC on 2026-12-18 in the baseline phase (`malformed-archive`: the output archive exceeded the allowed size). Tirion fixed it in session `sess_c73f52a2b83bec98` (commit `3d949fd`), the fix was deployed and the campaign was resumed at 10:49. The fix and the resume were made with a developer's help, which is why this is not an autonomous recovery.

| File | Establishes |
|---|---|
| `01-failed-attempt.journal.txt` | Privately held, not in the repository. The systemd journal of the failed attempt (exit 2; Gatekeeper skipped). It contains a private machine path and was never committed. |
| `01-failed-attempt.gazette.security-corrected.html`, `01-failed-attempt.gazette.security-corrected.record.json` | A derivative of the Gazette page written after that failed attempt: only its Content-Security-Policy changed, plus a banner and a provenance comment. The record lists the three differences. |
| `01-failed-attempt.gazette.md` | The Gazette written after that failed attempt, in Markdown. |
| `02-tirion-f4-session.txt` | The Tirion session's final report. |
| `03-fix-commit-3d949fd.txt` | The fix commit message. |
| `03-fix-docker.ts.redacted.diff`, `03-fix-docker.ts.redacted.record.json` | A derivative of the `src/verify/docker.ts` fix diff with 2 e-mail addresses replaced by `<redacted-email>` and 6 provenance lines prepended. The record lists the 8 differences. |
| `PROVENANCE.md` | For each derivative: the original's name, hash and size, where the original is held, the derivative's hash and size, the tool and every difference. |
| `04-deployment-and-resume.txt` | The deployed revision and the resume. |
| `05-recordings.txt` | The recordings made during this recovery. |
| `crew-config.json` | The rehearsal campaign's configuration. |

`2026-12-18-github-permission-retry-and-commit-date/`: the rehearsal campaign `rehearsal-isin-3`. The first Gatekeeper push was refused with GitHub 403. After the token was fixed, the retry published draft PR #1 (head `94d037ed27bd726b9d2e33534ee7a2b81c564441`, 6 kills, certificate `5ce036606e40da21198b3adb67cb4ef38377b05717e853e728213f44db081679`, final; class kill ratio 5/13 to 11/13), SonarQube OK. This is not part of the official campaign. PR #1 and official PR #8 use the same test path: never merge both.

| File | Establishes |
|---|---|
| `gatekeeper-run-blocked-403.txt` | The blocked run: the 403 blocker, exit 1. |
| `gatekeeper-run-retry-success.txt` | The retry: PR #1, SonarQube OK, exit 0. |
| `github-pr-1.json`, `github-fork-events.json` | The PR as GitHub reports it (created 2026-12-18T12:01:35Z) and the fork's events. |
| `github-commit-94d037e.json`, `github-base-commit-75d1970.json` | The generated commit and the base commit both show the date 2026-12-16T13:05:35Z. |
| `src-pipeline-git.ts-header.txt` | The header of `src/pipeline/git.ts` that states the commit date rule. |
| `vps-gatekeeper-summary-and-certificate-external.json` | The rehearsal's Gatekeeper summary and the certificate's recorded external block. |
| `vps-rehearsal-isin-3.run.jsonl.excerpt` | An excerpt of that rehearsal's run log. |

### `evidence/recovery/` (autonomous recovery drills; separate from the official campaign)

Six files. Five are coordinator drills on fixture items (`drill: pull-the-plug`, three SIGKILL scenarios each, all `pass: true`): `2026-12-17T14-09-33-027Z.json`, `2026-12-17T14-18-44-602Z.json`, `2026-12-17T15-42-50-744Z.json` and `2026-12-17T15-58-35-650Z.json` on Windows, and `2026-12-17T14-50-36-384Z.json` in a Linux container. They show that completed steps were not repeated and only the interrupted step ran again. The sixth, `2026-12-17T19-43-18-038Z-crew.json`, is the drill against the real crew (`crew-pull-the-plug`): the real crew was killed 3 times across 4 starts and 21 checks passed. EXPERIMENTS.md reported 20 of 20 for that drill at the time. The file holds 21 passing checks. The discrepancy is not explained here.

### `evidence/tirion-sessions.jsonl`

One line per Tirion session: task, session id, start and finish, outcome, models, tool-call counts, token usage, estimated cost and changed files. It shows that Tirion wrote the repository's code, tests, configuration, scripts and documentation. Costs in it are Tirion's local estimates. Some sessions are marked `incomplete`; that is Tirion's own completion status. One task text records that an independent rerun passed.

### Privately held

- the raw `run.jsonl` (sha256 above);
- 38 of the 39 certificate directories (137 MB, mostly archived PIT reports); their ids and hashes are in `certificates.manifest.json`;
- one rehearsal journal (`01-failed-attempt.journal.txt`) that contains a private machine path; it was never committed;
- the originals of the two evidence derivatives: the rehearsal Gazette page `01-failed-attempt.gazette.html` (sha256 `795ed1964cb401bca2011030f5837a836c41f3379f3d90c84ecb4a50e20bfe21`, 11,034 bytes) and the fix diff `03-fix-docker.ts.diff` (sha256 `e9b2e192764a59d8e20cd9896106793b55d749d53c221cb95c74079bd06d0918`, 6,243 bytes). They were removed from the current tree in commit `2eadf23` (a normal commit; history was not rewritten) and remain in Git history at `d71f954`;
- the replay logs and the fresh SonarCloud lookup of 2026-12-19 that back the replay table;
- the original Gazette and Gatekeeper summary.

## Validation results (2026-12-19)

These checks were made after the campaign. None of them is part of it.

- **Linux tests.** Ubuntu 24.04 on the project VPS, Node v22.23.4, fresh clone of `9118369`: `tests/writer/process-control.test.ts` 9 of 9 passed, including the 3 tests skipped on Windows (SIGKILL escalation, grandchild holding pipes, stopping a process tree). Recording: clip "linux-process-control-and-uncached-rebuild" is attempt 1 (the tests passed; the rebuild did not run because the operator's script had CRLF line endings). Clip "uncached-rebuild-archived-verifier" is attempt 2.
- **Uncached rebuild on the existing Docker daemon (not a fresh machine).** `docker build --no-cache` of the campaign's verifier build context, whose Dockerfile and `job.sh` are byte-identical to the ISIN certificate's archived files, under a new tag: 98 s, 12 steps executed, 1 cached (the pinned base image layer was already present). Existing images were not removed or changed. Content comparison with the certificate's recorded image `sha256:cbe2972f...`: the same 3,801 files; every jar, verifier script and seed-info file identical; 936 files differ, all Maven resolver bookkeeping (935 `_remote.repositories`, 1 `.lastUpdated`) that embeds download timestamps. The certificate replay still uses the recorded image (it is present locally); it was NOT run against the rebuilt image. A full fresh-machine reproduction remains unverified.
- **Cached public replay.** The ISIN certificate from a fresh public clone: 67 s with the recorded image already present.

## SonarQube on graveyard-shift PR #3

At `9118369` the gate was ERROR (new reliability D: 2 bugs S2871; new security C: 2 vulnerabilities Web:S7039). Fixed in `2eadf23` without accepting, suppressing or excluding any finding. On 2026-12-19 (analysis 06:36:51Z) SonarCloud passed the quality gate at the exact head `94b88cbb36725e2f428dfc24f672424a9d228a12`: new reliability A, new security A, new maintainability A, new duplicated lines 1.0%, security hotspots reviewed 100% (0 hotspots); 0 bugs, 0 vulnerabilities, 50 code smells. Coverage is not measured: the project uses SonarCloud's automatic analysis, which imports no coverage, and the gate has no coverage condition. A later documentation-only commit is analysed separately on PR #3; its result is not claimed here.

## Owner attestations

These statements are the owner's, given on 2026-12-19.

- **Human non-intervention.** The owner did not intervene in the official autonomous campaign `gs-official-20261218` (2026-12-18, 12:09:18 to 20:16:48 UTC). The campaign was observed while it ran: the Codex supervisor watched it in read-only mode and gave status updates, the operator (Claude Code) took read-only status snapshots and streamed the run log to the screen recorder, and the owner asked for status. These observations and status inquiries did not direct engineering decisions or change the campaign's execution. The post-run repairs, verification, revalidation and documentation, and the separate recovery drills, are not part of the campaign.
- **No employer materials.** No employer-owned source code, proprietary data, credentials, confidential information or other employer materials were used in this project.
- **Historical author e-mail.** Earlier commits carry the owner's personal e-mail address in their author metadata. The owner accepts this; Git history is not rewritten. Commits from `2eadf23` on use the GitHub noreply address.

## Limitations and pending owner decisions

Limitations:

- The Writer and Tirion costs are local estimates. No invoice was checked line by line. The Console figures were verified by the owner.
- A final certificate's EXTERNAL result is recorded text. The certificate id does not authenticate it. The fresh SonarCloud lookup is a separate check.
- The Auditor's verdicts are a model's opinion. Replay re-checks the quotes, not the opinion.
- 15 of the 72 kills are provisional. After the post-run revalidation, five reissued certificates cover 9 of them and three retained certificates cover the other 6. All 15 stay provisional pending external publication and exact-head SonarQube approval. The retained three have not been replayed again.
- 85 items were still queued when the crew stopped. The result is not the whole library.
- 7 items failed on class names containing `$`. A fix is not part of this pass.
- 42 of 86 rejections ended on the license-header rule and 34 on reflection. The Writer's guidance and the enforcement do not match. A fix is not part of this pass.
- There is no footage of the Gatekeeper phase.
- The human non-intervention statement is the owner's attestation (see "Owner attestations"); the run log cannot prove it on its own.
- Generated commit dates do not show real times (see the README).
- The main-branch SonarQube gate is pending until PR #3 is integrated: `main` is still the Day 1 revision. PR #3 passed the gate at `94b88cb` (see "SonarQube on graveyard-shift PR #3").
- A full fresh-machine reproduction remains unverified (see "Validation results").

Pending owner decisions:

1. Whether to publish the three revalidated classes to the fork as draft PRs. That needs a SonarQube OK at the exact heads before their certificates can become final. Deferred.
2. The integration of graveyard-shift PR #3 into `main` (a normal merge commit that keeps PR #2's commits, including the deployed revision `79e0383`), and a fresh SonarQube analysis of the resulting `main` commit.
3. A person's judgement of the suspected bug (`GenericValidator.matchRegexp` with an empty pattern). It is a model's opinion, not a confirmed Apache defect.

Resolved by the owner on 2026-12-19: the non-intervention and employer-materials attestations, and the acceptance of the historical author e-mail (see "Owner attestations").
