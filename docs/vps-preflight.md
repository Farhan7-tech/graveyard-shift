# VPS preflight (AWS), read-only

**Confirm the intended host and obtain owner approval before running these checks.** A shared host may run other projects. Every command below only reads state. Do not read other workloads' files or environment.

## Checks

| # | Check | Read-only command | Target | Why |
|---|-------|-------------------|--------|-----|
| 1 | CPU | `nproc` | 4 or more | PIT and Docker builds are parallel |
| 2 | RAM and swap | `free -h` | 8 GB RAM, some swap | JVM plus Node plus containers |
| 3 | Disk | `df -h`; `docker system df` | 40 GB free | Image, Maven cache, PIT output |
| 4 | OS, architecture | `cat /etc/os-release`; `uname -m` | `x86_64` (amd64) | The pinned image is amd64 |
| 5 | Docker present, who may use it | `docker version`; `docker info`; `id` | Installed, daemon reachable | Membership in the `docker` group equals root |
| 6 | cgroup limits | `docker info` (Cgroup Version, memory/CPU limit warnings); `stat -fc %T /sys/fs/cgroup` | Memory and CPU limits supported, no "No ... limit support" warnings | Needed to cap generated-code containers |
| 7 | Node.js | `node --version` | 22.18 or newer | `package.json` engines |
| 8 | Java, Maven (optional) | `java -version`; `mvn -version` | Optional | Verification runs inside the image |
| 9 | git | `git --version` | Installed | Clone and diff |
| 10 | Outbound HTTPS | `curl -sSI --max-time 10 https://api.anthropic.com`; same for `https://github.com`, `https://sonarcloud.io`, `https://repo.maven.apache.org`, `https://registry.npmjs.org` | Any HTTP response (even 401/404) | Proves egress, DNS and TLS |
| 11 | Clock sync | `timedatectl` | `System clock synchronized: yes` | TLS, logs, certificate timestamps |
| 12 | Uptime, pending reboot | `uptime`; `ls /var/run/reboot-required` (absence is fine) | No pending reboot | A reboot mid-campaign kills the run |
| 13 | Reboot policy | `grep -r Automatic-Reboot /etc/apt/apt.conf.d/` | Know whether unattended-upgrades reboots | Avoid surprise reboots overnight |
| 14 | Other workloads | `docker ps --format '{{.Names}}'`; `ss -ltn` | Names and ports only | Detect conflicts and shared use |
| 15 | Unprivileged project user | `getent passwd` (look for a dedicated user); `id <user>` | Separate user exists, not in sudo or docker unless decided | Isolation |
| 16 | Log disk use | `du -sh /var/log`; `journalctl --disk-usage` | Small relative to free disk | Full disk stops everything |

## Decision table

| Result | Decision |
|--------|----------|
| Host confirmed by owner; all targets met; no conflicting workloads | **Go** |
| Host confirmed; one soft target missed (for example 4 GB RAM with swap, 20-40 GB disk, a reboot policy that can be adjusted by the owner); other workloads present but separable | **Go with limits**: lower parallelism, smaller campaign, owner-set resource caps |
| Host not confirmed; not amd64; no Docker or no cgroup limits; under 2 CPU or 4 GB RAM; under 20 GB free; no HTTPS egress to required hosts; the project user would need docker group or root to share with other workloads | **Stop** |

## Isolation rules

- Own unprivileged user for this project, own directory in its home. No shared directories.
- No access to other projects' containers, volumes, files or environment.
- Generated code never gets the Docker socket. It runs only in a verification container with resource limits and no host mounts beyond the work directory.
- The Docker group equals root: only the controlling process (not generated code) runs as a Docker-capable user, and the owner decides who that is.

## Not part of this list (they change the system)

Installing or updating packages, creating users, adding anyone to the `docker` group, editing firewall or security-group rules, changing swap, `sysctl`, cron or systemd units, `apt` configuration, pulling images, starting or stopping containers, `docker system prune`, rebooting, and any write outside this project's own directory. These need the owner's explicit approval after the preflight.
