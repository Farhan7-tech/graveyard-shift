# Provenance of the derived evidence files

Two files in this folder are derivatives of evidence that was committed earlier. Both were made by `scripts/derive-public-evidence.ts` on 2026-12-19. The originals were removed from the current tree in commit `2eadf23` (a normal commit; history was not rewritten). Each original is held privately with its hash, and each remains in Git history at commit `d71f954`.

Each derivative has a record file that lists every difference. The records and this page agree.

A third file of this folder, `01-failed-attempt.journal.txt`, is held privately and was never committed, because it contains a private machine path. It has no derivative.

## 1. Rehearsal Gazette page

| Item | Value |
|---|---|
| Original name | `evidence/rehearsal-recovery/2026-12-18-baseline-archive/01-failed-attempt.gazette.html` (the Gazette of the failed first VPS rehearsal, 2026-12-18) |
| Original sha256 | `795ed1964cb401bca2011030f5837a836c41f3379f3d90c84ecb4a50e20bfe21` |
| Original size | 11,034 bytes |
| Where the original is held | privately; also in Git history at `d71f954` |
| Derivative name | `01-failed-attempt.gazette.security-corrected.html` |
| Derivative sha256 | `1c6be414af244f547a78affa718d1dac462fc5fdf9e83448b2aebe9199e1e74b` (stored only in the record, not in the file) |
| Derivative size | 11,879 bytes |
| Tool | `scripts/derive-public-evidence.ts` (kind `csp-hash`) |
| Record | `01-failed-attempt.gazette.security-corrected.record.json` |

Differences (exactly 3):

1. Line 6, column 82: the Content-Security-Policy token `'unsafe-inline'` is replaced by `'sha256-Of9gKSe9Hak32rCiGcwmVYizkkasBscQslKNmkxImqo='`, the hash of the unchanged stylesheet.
2. One inserted HTML provenance comment after original line 6 (derivative line 7).
3. One inserted banner paragraph after original line 42 (derivative line 44), after `<body>`.

Reversibility check: removing the two insertions and undoing the one replacement gives the original bytes exactly. All other content is unchanged.

## 2. Fix diff of `src/verify/docker.ts`

| Item | Value |
|---|---|
| Original name | `evidence/rehearsal-recovery/2026-12-18-baseline-archive/03-fix-docker.ts.diff` (`git show` of fix commit `3d949fd`) |
| Original sha256 | `e9b2e192764a59d8e20cd9896106793b55d749d53c221cb95c74079bd06d0918` |
| Original size | 6,243 bytes |
| Where the original is held | privately; also in Git history at `d71f954` |
| Derivative name | `03-fix-docker.ts.redacted.diff` |
| Derivative sha256 | `6b96f2517d92ed5b4d7857120883de543b6cfdfbfa76c7cb8c03f33fb3ad1224` |
| Derivative size | 6,623 bytes |
| Tool | `scripts/derive-public-evidence.ts` (kind `redact-email`) |
| Record | `03-fix-docker.ts.redacted.record.json` |

Differences (8):

1. Six inserted provenance lines at the top (derivative lines 1 to 6), each starting with `# `: the derivative label, the original sha256, `derivedAt`, the tool, the kind (`redact-email`) and the redaction count (2).
2. Original line 2, column 16 (derivative line 8): one e-mail address (19 UTF-8 bytes, sha256 of the removed text `e3000ba9b5753cc90ea0932324e9904f7a343a074a00f08d8abc443da572bf63`) replaced by `<redacted-email>`.
3. Original line 16, column 37 (derivative line 22): one e-mail address (21 UTF-8 bytes, sha256 of the removed text `cd29c5ac348a026a3ec5286890908fffb5bf6ab77f20672171be323a70c95026`) replaced by `<redacted-email>`.

Reversibility check: removing the six provenance lines and restoring the two e-mail addresses gives the original. All other content is unchanged. The removed addresses are not stored in this repository; the record keeps only their hashes and lengths.

## Commit author metadata

Repository commits from `2eadf23` on use the GitHub noreply address. Earlier commits keep their original author metadata, because history was not rewritten.
