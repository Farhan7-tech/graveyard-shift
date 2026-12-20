# Morning Report · 18 December 2026

**Post-run executive summary** of `gs-official-20261218`. This retrospective uses the corrected campaign counts. Both Gazette editions remain unchanged.

**16 draft PRs are ready for human review on the fork.** All 16 passed SonarQube at their exact heads. The crew accepted 31 changes across 19 test files in 7h 05m 38s. Including Gatekeeper, the run took 8h 07m 30s. No PR went to upstream Apache.

| Newly killed mutations | Certificate status |
|---|---|
| **57 final** | 23 final certificates, all replayed successfully after the run |
| **15 provisional** | 8 provisional certificates across three blocked classes |
| **72 total** | Distinct mutations killed by accepted tests |

## What failed

Gatekeeper exited 1. Its recheck omitted unchanged survivors, so it could not reissue certificates for `GenericTypeValidator`, `ValidatorResources` and `routines.DomainValidator`. Seven other work items failed on class names containing `$`. Of 86 rejections, 42 involved license headers and 34 involved reflection.

The crew stopped with 85 items queued when it could no longer fund the next item and finishing reserve. **Campaign spend was $48.01 of $51.50**, combining Tirion’s Writer estimates with provider-reported Triager and Auditor costs. The ledger does not establish the final invoice.

## Three decisions for maintainers

1. **Review the 16 draft PRs.** Start with [ISIN #8](../certificates/official-20261218/wi_8a63dc648dc3f429/), where two tests killed seven previously surviving mutants.
2. **Keep the 15 provisional kills separate.** Decide whether to pursue fork publication for the three blocked classes. Require a passing gate at each final head before counting those kills as final.
3. **Investigate the empty pattern in `GenericValidator.matchRegexp`.** Compare the documented contract with the observed result before filing a defect. The model raised a suspicion, which needs human judgement.

[Full campaign report](official-campaign.md) · [Evidence index](official-campaign.md#evidence-index) · [Corrected Gazette and all 21 actions](../runs/gs-official-20261218/gazette-corrected/gazette.md#full-action-list) · [Sanitized log](../runs/gs-official-20261218/run.sanitized.jsonl) · [Certificate manifest](../runs/gs-official-20261218/certificates.manifest.json)

One certificate is public in full. The manifest identifies the others by hash.
