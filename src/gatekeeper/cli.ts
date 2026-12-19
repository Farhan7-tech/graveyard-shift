/**
 * Command line of the Gatekeeper: `gatekeeper --state <name> --target <name> [--class <SimpleName>]... [--dry-run]`.
 * Every name is a name inside the work root, resolved only through resolveInWorkspace.
 */
import { mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { redactSecrets } from "../env.js";
import { resolveInWorkspace, workRoot } from "../fs/workspace.js";
import { LeaseHeldError } from "../workflow/coordinator.js";
import { checkAccess } from "./access.js";
import { runGatekeeper, type GatekeeperOptions } from "./run.js";

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const USAGE = `Usage:
  gatekeeper --state <name> --target <name> [--class <SimpleName>]... [--dry-run]
             [--baseline <name>] [--baseline-tests <n>] [--allow-missing-references] [--target-config <name>]
             [--retry-class <ClassName>] [--revalidate-class <FullClassName>]...
  gatekeeper --check-access --target <name> [--target-config <name>]

--state and --target are names inside the work root (GRAVEYARD_WORK_ROOT, or .work): the crew's state directory and
the local clone of the target. GITHUB_TOKEN (a fine-grained token limited to the fork) comes from the environment only.
--target-config is a file name inside config/ and must be the one pinned to the campaign by "crew run" (default: the pinned one).
--dry-run reads the fork and prints what would be published; it pushes and opens nothing.
--check-access verifies the fork rules, then runs git push --dry-run of the base commit to refs/heads/graveyard/access-check
with the token; it prints "push access: ok" (exit 0) or Git's redacted error (exit 1) and never writes a ref. It needs no --state.
A publication that fails for a retryable reason (HTTP 401/403, a network error, a timeout, HTTP 5xx) is retried by the next run, up to 3 times.
--retry-class <ClassName> takes a full class name (a simple name only when exactly one recorded class has it) and re-opens one class that was concluded with such a retryable publication blocker, provided no branch or pull request
exists for it on the fork; it refuses any other blocker. The recheck and the certificates are reused.
--revalidate-class <FullClassName> (repeatable) rechecks again a class whose blocker was raised at recheck or reissue, reissues its certificates and prints a
fork-only publication plan; it publishes nothing and makes no SonarQube, correction or model call. It works only in a copy of a finished
state made by scripts/postrun-copy.ts (--state names that copy), refuses --retry-class, --dry-run and --class, and runs only the classes it names.
--baseline names the crew's baseline mutations.xml when the state directory holds no fresh baseline of its own.
GRAVEYARD_SONAR_TIMEOUT_S (default 1200) is how long to wait for SonarQube to analyse a head.`;

function positiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

/** `--check-access`: 0 when the token can push to the fork, 1 with the redacted error otherwise, 2 for a usage error. */
async function accessCheck(target: string | undefined, targetConfig: string | undefined, io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  if (target === undefined) {
    io.err(`gatekeeper --check-access needs --target.\n${USAGE}\n`);
    return 2;
  }
  const root = workRoot(env);
  mkdirSync(root, { recursive: true });
  try {
    await checkAccess({ workRoot: root, targetRepo: resolveInWorkspace(root, target), targetConfig, env });
    io.out("push access: ok\n");
    return 0;
  } catch (error) {
    io.err(`${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
}

/** Runs the CLI and returns the exit code: 0 ready or planned, 1 blockers or failures, 2 usage, 3 campaign busy. */
export async function main(argv: readonly string[], io: CliIo, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        state: { type: "string" },
        target: { type: "string" },
        "target-config": { type: "string" },
        class: { type: "string", multiple: true },
        "dry-run": { type: "boolean" },
        "retry-class": { type: "string" },
        "revalidate-class": { type: "string", multiple: true },
        "check-access": { type: "boolean" },
        baseline: { type: "string" },
        "baseline-tests": { type: "string" },
        "allow-missing-references": { type: "boolean" },
      },
      strict: true,
    });
    if (values["check-access"] === true) return await accessCheck(values.target, values["target-config"], io, env);
    if (values.state === undefined || values.target === undefined) {
      io.err(`gatekeeper needs --state and --target.\n${USAGE}\n`);
      return 2;
    }
    const root = workRoot(env);
    mkdirSync(root, { recursive: true });
    const options: GatekeeperOptions = {
      stateDir: resolveInWorkspace(root, values.state),
      workRoot: root,
      targetRepo: resolveInWorkspace(root, values.target),
      targetConfig: values["target-config"],
      classes: values.class ?? [],
      dryRun: values["dry-run"] === true,
      retryClass: values["retry-class"],
      revalidateClasses: values["revalidate-class"] ?? [],
      baseline: values.baseline,
      baselineTests: positiveInteger(values["baseline-tests"], "--baseline-tests"),
      allowMissingReferences: values["allow-missing-references"] === true,
      env,
      out: (line) => io.out(`${line}\n`),
    };
    const run = await runGatekeeper(options);
    if (run.summary === null) return 0;
    io.out(`${JSON.stringify(run.summary, null, 2)}\n`);
    if (run.publicationPlan !== undefined && run.publicationPlan !== null) {
      // Other classes of the copy keep their recorded blockers; only the revalidated ones decide the exit code.
      const named = new Set(run.publicationPlan.map((p) => p.className));
      const unfinished = run.campaign?.outcomes.some((o) => o.outcome === "failed" || o.outcome === "parked") ?? false;
      return unfinished || run.summary.classes.some((c) => named.has(c.className) && c.blocker !== null) ? 1 : 0;
    }
    const failed = run.campaign?.outcomes.some((o) => o.outcome === "failed" || o.outcome === "parked") ?? false;
    return failed || run.summary.classes.some((c) => c.blocker !== null) ? 1 : 0;
  } catch (error) {
    io.err(`${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
    return error instanceof LeaseHeldError ? 3 : 2;
  }
}
