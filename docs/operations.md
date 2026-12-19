# Operations: running the campaign on the VPS

Target host: Ubuntu 24.04, dedicated user `graveyard` (no sudo), rootless Docker at `unix:///run/user/1001/docker.sock` (systemd user service `docker.service`), lingering enabled, user slice limited to 3.2 GB and 1.9 CPU. Checkout: `/home/graveyard/gs`, pinned to a commit. Work root: `/home/graveyard/gs-work` (`GRAVEYARD_WORK_ROOT`). All commands below run as `graveyard`, in `/home/graveyard/gs` unless stated. Nothing here needs root.

The unit file, the runner and the secret helper are in `deploy/vps/`: `graveyard-campaign.service`, `run-campaign.sh`, `set-secrets.sh`, `campaign.env.example`.

## 1. Install from a fresh clone at a pinned commit

```
git clone <crew repository URL> ~/gs                                 # the URL of this repository, given by the owner
cd ~/gs && git checkout --detach <commit>                              # the pinned commit
git rev-parse HEAD                                                     # record it next to the campaign
npm ci                                                                 # needs network once; Node 22.18 or newer
mkdir -p ~/gs-work ~/.config/graveyard-shift ~/.config/systemd/user
```

Check the prerequisites without changing anything: `node --version`, `docker version`, `docker info` (cgroup version and limits), `tirion --version`, `claude --version`, `loginctl show-user graveyard -p Linger` (must say `Linger=yes`), `systemctl --user is-active docker.service`.

Secrets, by the owner, interactively (values are never echoed and never in argv):

```
bash deploy/vps/set-secrets.sh
```

It writes `~/.config/graveyard-shift/secrets.env` (mode 600), passes the Anthropic key to `tirion auth set anthropic` on stdin and prints only which variables are set.

Campaign settings:

```
cp deploy/vps/campaign.env.example ~/.config/graveyard-shift/campaign.env
chmod 600 ~/.config/graveyard-shift/campaign.env
$EDITOR ~/.config/graveyard-shift/campaign.env      # CAMPAIGN, STATE, TARGET, BASELINE, LIMIT_USD
```

Unit:

```
cp deploy/vps/graveyard-campaign.service ~/.config/systemd/user/
systemctl --user daemon-reload
```

## 2. Source fetching

The public reference texts listed in `config/sources.json` are fetched into the work root and pinned in `config/sources.lock.json` (url, revision, retrieval time, sha256, license). This needs network access:

```
npx tsx scripts/fetch-sources.ts             # keeps texts that already match the lock
npx tsx scripts/fetch-sources.ts --refresh   # fetches everything again
```

A campaign reads the pinned texts only; it never fetches during a run. The Apache sources come from the target clone at its base commit.

## 3. Target clone and verifier image

The target clone lives in the work root under the name used as `TARGET` (for example `commons-validator`): a clone of the fork named in `config/target.json`, checked out at its `baseCommit`.

```
git clone https://github.com/Farhan7-tech/commons-validator ~/gs-work/commons-validator
git -C ~/gs-work/commons-validator checkout --detach 75d197070fe8e640b02518065ca4d2ee997df575   # baseCommit of config/target.json
```

Build the isolated verifier image (JDK 21, Maven and PIT exist only inside it). The build runs online once and records what was built in `evidence/verifier-image.json`:

```
export DOCKER_HOST=unix:///run/user/1001/docker.sock
npx tsx scripts/build-verifier-image.ts --target commons-validator --target-config target-campaign.json
docker image ls graveyard-verifier
```

`--target-config` (also accepted by `crew run` and the Gatekeeper) is a file name inside `config/`, never a path; the default is `target.json`, which the existing certificates and benchmarks use. The official campaign covers the whole library with `config/target-campaign.json` (the same as `target.json` except `targetClasses` and `targetTests`, both `org.apache.commons.validator.*`), set as `TARGET_CONFIG` in `campaign.env`. Its image is recorded in `evidence/verifier-image.target-campaign.json` (the default keeps `evidence/verifier-image.json`). The crew pins the name and the sha256 of the file in `crew-config.json` on the first start and refuses a later start, or a Gatekeeper run, with another name or a changed file.

The image is tagged `graveyard-verifier:<12 hex of the content hash of Dockerfile, job.sh and config>`.

## 4. Start, stop, recover

```
systemctl --user start graveyard-campaign        # start, or resume after any interruption
systemctl --user stop graveyard-campaign         # stop safely (SIGTERM, then the control group, SIGKILL after 120 s)
systemctl --user restart graveyard-campaign
```

The crew is resume-safe: completed work items are skipped, saved checkpoints are resumed, a step a dead run left open is marked unknown and repeated by itself, and a paid model call is never paid twice. So **recovering after an interruption (a reboot, a crash, a stop) is just starting the unit again.** With `Restart=on-abnormal` the service manager does this itself after 60 s when the run ends abnormally (killed by a signal, for example the kernel's OOM killer), at most 5 times an hour (`StartLimitBurst=5`); that automatic restart is a recovery and shows up in `run.jsonl` as another `campaign.started` and in the Gazette's incident report as a restart. If the start limit is reached the unit stays failed: look at the log first, then `systemctl --user reset-failed graveyard-campaign` and start it again.

Only one coordinator may hold a campaign's lease. A second start while one is running waits for the lease and then refuses; it does not corrupt anything.

A normal run is: `crew run`, then the Gatekeeper (`npx tsx scripts/gatekeeper.ts --state "$STATE" --target "$TARGET" --target-config "$TARGET_CONFIG"`; its failure never fails the run), then the Gazette. A crew exit of 0, or of 1 (some items failed or were parked: a normal end of the pass), is completion: the Gatekeeper and the Gazette still run and the unit ends cleanly without a restart. Exit 2 (usage or configuration) and 3 (the campaign is held by another process) skip the Gatekeeper and leave the unit failed for a person to look at.

## 5. Watch it

Service status and resource use:

```
systemctl --user status graveyard-campaign
systemctl --user show graveyard-campaign -p MainPID,MemoryCurrent,CPUUsageNSec
systemd-cgtop --user
docker stats --no-stream
docker ps --format '{{.Names}}\t{{.Status}}'      # verifier containers are named gs-verify-*
df -h ~ && docker system df
```

Live, sanitized logs (secrets are redacted at capture, in `run.jsonl` and on standard output):

```
journalctl --user -u graveyard-campaign -f
tail -F ~/gs-work/<STATE>/run.jsonl
```

Progress, budget and report (names are `STATE`, inside the work root):

```
npm run --silent crew -- status --state <STATE>      # item counts, dispositions, lease, open clusters
npm run --silent crew -- report --state <STATE>      # report.json and report.md; includes the budget block
npm run --silent gazette -- --state <STATE>          # gazette.html and gazette.md in the state folder
```

Remaining budget: the report's "Budget" section (limit, opening balance, spent, remaining), also "The ledger" in the Gazette. Spend is the cost ledger's `cost.sqlite`; a call whose cost is unknown is charged at its full reservation and counted as unknown, never as zero.

## 6. Read-only event stream for the Windows recorder

From the Windows machine, over SSH, nothing on the VPS is written:

```
ssh graveyard@<host> "tail -F /home/graveyard/gs-work/<STATE>/run.jsonl" | node recording-studio/cli.mjs watch --log -
```

`recording-studio/` belongs to the recorder on the Windows machine, not to this repository. Do not forward the Docker socket or any credential.

## 7. After the campaign

`gazette.html` and `gazette.md` are in the state folder. They are rendered from the outcomes ledger, the cost ledger, `run.jsonl`, `crew-config.json`, the certificates and, when present, `gatekeeper/summary.json`; they are rewritten from scratch (temporary file, then rename) on every run, so the command can be repeated at any time:

```
npm run --silent gazette -- --state <STATE> [--feature <certificate id>] [--baseline <name>] [--out <name>]
```

`--baseline <name>` is needed only when the campaign used a baseline file instead of `fresh`, so the original survivors and uncovered mutations can be counted. Replay a certificate (no model call, no secret):

```
npx tsx scripts/verify-certificate.ts <STATE>/certificates/<item id>
```

Keep `run.jsonl`, `ledger.sqlite`, `cost.sqlite` and `certificates/` unchanged: they are the campaign's evidence.
