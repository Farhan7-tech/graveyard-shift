# Example certificates

## Official example

`official-20261218/wi_8a63dc648dc3f429/` is the final Proof-of-Kill certificate for `routines.ISINValidator#checkCode` from the official campaign `gs-official-20261218` (fork PR #8, id `b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4`, 3 claimed and 4 additional kills, SonarQube OK at head `8f79e45f05f9b556fd89c5ae1f08a808b84ff6b5`). Do not edit anything in it: its bytes are hashed.

Replay it from a fresh clone (needs Node.js, npm and Docker; no credentials, no model):

```
npm install
npx tsx scripts/verify-certificate.ts official-20261218/wi_8a63dc648dc3f429 --expect-id b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4
```

The verifier image is built once from the archived Dockerfile (network needed once; that path was not timed. For reference, building the campaign's verifier image took 111 s on a 4 vCPU host). Measured from a fresh public clone with the image already present: INTEGRITY PASS, REPRODUCED PASS, EXTERNAL PASS in 67 s. Add `--integrity-only` to check only the hashes. A copy with one byte appended to `artifacts/candidate-test.java` fails INTEGRITY, and REPRODUCED is then not run (exit 1).

The other 38 certificate directories of the campaign are held privately; their ids and hashes are in `runs/gs-official-20261218/certificates.manifest.json`. See `docs/official-campaign.md`.

## Historical: the Day 2 example

`wi_fa0fea1429ca1d78/` is a Proof-of-Kill certificate from the first real kill (campaign `day2-isin`, ISINValidator). It holds the certificate (`certificate.json`, `certificate.md`) and the artifacts needed to check it: the candidate test and patch, the Docker job, surefire results, the PIT report of the verification run, the Auditor's verdict and the source excerpts. Its bytes are hashed; do not edit anything in it.

## Verify it from a fresh clone

```
npm install
npx tsx scripts/verify-certificate.ts wi_fa0fea1429ca1d78 --integrity-only
```

This checks the integrity of the certificate and its artifacts. Without `--integrity-only` the script also reproduces the result in Docker, which needs Docker and the verifier image:

```
npx tsx scripts/verify-certificate.ts wi_fa0fea1429ca1d78
```

## PROVISIONAL

The certificate says PROVISIONAL because SonarQube has not analysed the final commit, so no passing external result for it is recorded. It becomes final only after that analysis passes.

## Sources

Files under `artifacts/sources/` are excerpts:

- `source-2.txt` and `source-4.txt` come from Wikipedia and are licensed CC BY-SA 4.0; the revision URLs are recorded in `certificate.json`.
- `source-1.txt` and `source-3.txt` come from Apache Commons Validator and are licensed Apache-2.0.

See `NOTICE`.
