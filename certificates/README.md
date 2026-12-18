# Example certificate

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
