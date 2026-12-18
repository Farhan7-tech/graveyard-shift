# THE GRAVEYARD GAZETTE

Campaign `rehearsal-isin-1` · 2026-12-18 (UTC)

## Review decision

**No human review action is recorded.**

- **Elapsed time:** 9 min 16 s (2026-12-18T10:24:49Z to 2026-12-18T10:34:04Z; last log record; the log does not record a finish)
- **Coordinator running:** 9 min 16 s with a coordinator running; 0.0 s between runs
- **Restarts:** 0 (the coordinator started 1 time)
- **Spend:** $0.00 spent of a $4.00 limit; $4.00 remaining
- **Gate:** not run (no gatekeeper summary in the state)

Elapsed time runs from the first to the last record of run.jsonl. The log cannot show whether anyone intervened; that is the operator's claim, not something derived here.

## Summary

**Campaign counts (zeros are kept)**

| Measure | Count | Meaning |
| --- | --- | --- |
| Original survivors | not available | the campaign used a baseline file; pass --baseline \<name\> to count its survivors and uncovered mutations |
| Original uncovered | not available | the campaign used a baseline file; pass --baseline \<name\> to count its survivors and uncovered mutations |
| Candidate mutations registered | 0 | survivors plus uncovered mutations the plan turned into clusters |
| Clusters attempted | 0 | a recorded disposition other than already killed |
| Clusters accepted | 0 | test verified, audited and certified |
| Clusters held | 0 | the Auditor found an assertion unsupported or uncertain |
| Clusters rejected | 0 | no verified test within the allowed rounds |
| Clusters deferred | 0 | the Triager found no documented contract or no distinguishable mutation |
| Agent failures | 0 | an agent itself failed; not a finding about the cluster |
| Parked items | 0 | stopped for a person (for example a conflict with an existing ref) |
| Distinct verified mutations | 0 | newly killed by an accepted test |
| Accepted tests | 0 | test files committed in the local clone |
| Suspected bugs | 0 | the Auditor says the test's expectation contradicts the documentation |
| Unresolved mutations | 0 | not killed and not set aside |
| Suspected equivalent | 0 | an opinion of the Triager, not a finding |
| Infrastructure errors | 0 | not rejections; retried on the next run |
| Clusters still open | 0 | clusters with a mutation not yet settled |

## Gate and pull requests

Gatekeeper: not run. The state holds no gatekeeper/summary.json, so there is no pull request or SonarQube result to report.

## Incident report

Run log: 3 records; no torn last line; 0 corrupt lines. An automatic restart by the service manager is a recovery and appears here as a restart.

**Incident counts (zeros are kept)**

| Event | Count |
| --- | --- |
| coordinator restarts | 0 |
| distinct coordinator runs in the log | 1 |
| items that ended in an infrastructure error | 0 |
| items resumed from a saved checkpoint | 0 |
| step attempts a dead run left open (outcome marked unknown) | 0 |
| step attempts adopted from a dead run | 0 |
| step attempts discarded | 0 |
| finished steps reused instead of repeated | 0 |
| Writer rounds adopted from a dead run | 0 |
| Writer rounds whose outcome was unknown after a crash | 0 |
| model calls whose outcome was unknown after a crash | 0 |
| model calls that failed | 0 |
| torn log lines repaired | 0 |
| git ref conflicts | 0 |
| items that failed | 0 |
| items parked | 0 |
| campaign stopped before the queue was empty | 0 |
| warnings: a native tool was probably attempted | 0 |
| recovery-drill holds armed | 0 |

## The ledger

- **Limit:** $4.00
- **Opening balance (spend before this campaign):** $0.00
- **Spent:** $0.0000
- **Remaining:** $4.0000

- **Total charged:** $0.0000 (known costs plus the full reservation of each call whose cost is unknown)
- **Writer, local estimate by Tirion:** $0.0000
- **Triager and Auditor, reported by the provider:** $0.0000
- **Calls with unknown cost:** 0
- **Per attempted cluster:** undefined
- **Per accepted cluster:** undefined
- **Per verified mutation:** undefined
- **Seconds per attempted cluster (mean, median):** undefined, undefined
- **Configured models:** Triager claude-sonnet-5-5; Auditor claude-opus-5-5

The Writer's amount is Tirion's local estimate and the other agents' amounts are what the provider reported; they are shown separately and are not a common measure. Undefined means the divisor is zero.

No model call is recorded.

## Agent timeline

**Agent timeline per item**

| Item | First record | Stages (duration) | Handoffs |
| --- | --- | --- | --- |
| baseline phase | 2026-12-18T10:24:49Z | baseline not completed | none |

## Notes and definitions

Generated from the outcomes ledger, the cost ledger, run.jsonl, crew-config.json, the certificates and, when present, the Gatekeeper summary. Nothing is estimated or taken from a previous report.

- attempted: items with a recorded disposition other than already\_killed
- held: held\_unsupported plus uncertain
- deferred: the Triager read the evidence and found no documented contract or no distinguishable mutation; agent\_failure: an agent itself failed (invalid output twice, provider error) and is counted apart
- Writer cost is a local estimate made by Tirion; Triager and Auditor cost is reported by the provider; the two amounts are shown separately and are not a common measure
- cost per attempted cluster, per accepted cluster and per verified mutation: total charged cost of the campaign (known costs plus the full reservation of each unknown call) divided by the count
- undefined: the divisor is zero

Sources not found in this state:

- gatekeeper/summary.json (the Gatekeeper has not run)
- certificates/ (no certificate was written)

*Generated 2026-12-18T10:34:07.611Z from the campaign's ledgers and logs. This file is rewritten from scratch on every run.*
