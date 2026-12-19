# Run log sanitization report

- Input: `run.jsonl`
- Output: `run.sanitized.jsonl`
- Input sha256 (raw): `ea559cd378b76c3672e0eb87fd8670e7b79ce7dfede580b0cd9a63e270b1fd2b`
- Output sha256 (sanitized): `2ae73be2c045fcea0f8ed6b89831f8c1bef21b484e3e449ba20b1b455ca1d51b`
- Records in: 19170
- Records out: 19170
- Credential-like strings found: 0 (any would have failed the run without writing)

The input was not modified: it was only read, and its sha256 was computed again after the output was written and is the same.

## Rules

| Rule | Replacements | Description |
| --- | ---: | --- |
| windows-home-path | 0 | C:\Users\<user> (also C:/Users, /mnt/c/Users, /c/Users and JSON-escaped forms) -> <HOME> |
| unix-home-path | 6 | /home/<user> and /Users/<user> (also JSON-escaped forms) -> <HOME> |
| private-host-name | 0 | ip-<digits>-<digits>-<digits>-<digits> -> <HOST> |
| **total** | **6** | |
