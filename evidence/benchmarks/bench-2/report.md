# Graveyard Shift report: day2-bench-2

## Clusters

- attempted: 10
- accepted: 6
- held (unsupported or uncertain): 1
- rejected: 1
- deferred (no documented contract or no distinguishable mutation): 2
- agent failures (an agent failed; not a finding about the cluster): 0
- suspected bugs: 0
- already killed (skipped): 0
- infrastructure errors (not rejections): 0
- remaining open clusters: 22

## Mutations

- distinct mutations killed: 14
- suspected equivalent (opinion of the Triager): 7
- unresolved: 6
- open: 30
- tests accepted: 6
- new test methods that killed nothing new (information, not a rejection): 0

## Time

- mean seconds per attempted cluster: 138.2
- median seconds per attempted cluster: 159.9
- stage accept_audit: 0.0 %
- stage accept_brief: 1.1 %
- stage audit: 7.7 %
- stage certify: 0.8 %
- stage input: 0.0 %
- stage output: 0.0 %
- stage record: 0.0 %
- stage scout: 0.1 %
- stage triage: 14.0 %
- stage write_verify: 76.2 %

## Cost

- total charged: $2.8618
- total known: $2.8618
- Writer, local estimate by Tirion: $0.5998
- Triager and Auditor, provider-reported: $2.2620
- calls with unknown cost: 0
- per attempted cluster: $0.2862
- per accepted cluster: $0.4770
- per verified mutation: $0.2044
- agent auditor: 7 call(s), known $1.2018, 0 unknown, charged $1.2018
- agent triager: 11 call(s), known $1.0602, 0 unknown, charged $1.0602
- agent writer: 10 call(s), known $0.5998, 0 unknown, charged $0.5998

## Budget

- limit: $7.00
- opening balance: $0.00
- spent: $2.8618
- remaining: $4.1382

## Definitions

- attempted: items with a recorded disposition other than already_killed
- held: held_unsupported plus uncertain
- deferred: the Triager read the evidence and found no documented contract or no distinguishable mutation; agent_failure: an agent itself failed (invalid output twice, provider error) and is counted apart
- Writer cost is a local estimate made by Tirion; Triager and Auditor cost is reported by the provider; the two amounts are shown separately and are not a common measure
- cost per attempted cluster, per accepted cluster and per verified mutation: total charged cost of the campaign (known costs plus the full reservation of each unknown call) divided by the count
- undefined: the divisor is zero
