# Graveyard Shift report: day2-bench

## Clusters

- attempted: 10
- accepted: 3
- held (unsupported or uncertain): 1
- rejected: 0
- deferred: 6
- suspected bugs: 0
- already killed (skipped): 0
- infrastructure errors (not rejections): 0
- remaining open clusters: 24

## Mutations

- distinct mutations killed: 8
- suspected equivalent (opinion of the Triager): 0
- unresolved: 15
- open: 34
- tests accepted: 3
- new test methods that killed nothing new (information, not a rejection): 0

## Time

- mean seconds per attempted cluster: 164.5
- median seconds per attempted cluster: 51.8
- stage accept_audit: 0.0 %
- stage accept_brief: 0.0 %
- stage audit: 5.3 %
- stage certify: 0.6 %
- stage input: 0.0 %
- stage output: 0.0 %
- stage record: 0.0 %
- stage scout: 0.0 %
- stage triage: 28.8 %
- stage write_verify: 65.2 %

## Cost

- total charged: $1.9131
- total known: $1.9131
- calls with unknown cost: 0
- per attempted cluster: $0.1913
- per accepted cluster: $0.6377
- per verified mutation: $0.2391
- agent auditor: 4 call(s), known $0.7071, 0 unknown, charged $0.7071
- agent triager: 39 call(s), known $0.9351, 0 unknown, charged $0.9351
- agent writer: 4 call(s), known $0.2708, 0 unknown, charged $0.2708

## Budget

- limit: $12.00
- opening balance: $0.00
- spent: $1.9131
- remaining: $10.0869

## Definitions

- attempted: items with a recorded disposition other than already_killed
- held: held_unsupported plus uncertain
- cost per attempted cluster, per accepted cluster and per verified mutation: total charged cost of the campaign (known costs plus the full reservation of each unknown call) divided by the count
- undefined: the divisor is zero
