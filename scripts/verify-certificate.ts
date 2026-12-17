/**
 * Replay a Proof-of-Kill certificate and print three independent results: INTEGRITY, REPRODUCED, EXTERNAL.
 *
 *   npx tsx scripts/verify-certificate.ts <certificate-name> [--integrity-only] [--clone <name>]
 *
 * <certificate-name> and --clone are names inside the work root (environment variable GRAVEYARD_WORK_ROOT,
 * default .work under the current directory), never free paths. A certificate is looked up in the work root and
 * then in the repository's certificates/ folder. REPRODUCED needs Docker, the verifier image (or its Dockerfile)
 * and the reproduction adapter src/certificate/reproduce-adapter.ts; no model call and no credential is used.
 *
 * Exit codes: 0 INTEGRITY and REPRODUCED passed (INTEGRITY alone with --integrity-only), 1 a check failed or
 * could not run, 2 usage error.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { findCertificateDir, formatReport, loadCertificate, verifyCertificate } from "../src/certificate/verify.js";
import type { ReproducePort } from "../src/certificate/reproduce-port.js";
import { resolveInWorkspace, WorkspacePathError, workRoot } from "../src/fs/workspace.js";
import { workDirProblem } from "../src/pit/maven.js";

const USAGE = "usage: verify-certificate <certificate-name> [--integrity-only] [--clone <name>]";
const ADAPTER = ["src", "certificate", "reproduce-adapter.ts"];

class UsageError extends Error {}

function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * Loads the adapter the integration step provides. It must export `createReproducePort(): ReproducePort`.
 * Returns null when it is not installed; the verifier then reports REPRODUCED as unavailable (never as passed).
 */
async function loadPort(root: string): Promise<ReproducePort | null> {
  const file = join(root, ...ADAPTER);
  if (!existsSync(file)) {
    return null;
  }
  const module: unknown = await import(pathToFileURL(file).href);
  const factory = (module as { createReproducePort?: unknown }).createReproducePort;
  if (typeof factory !== "function") {
    throw new Error(`${ADAPTER.join("/")} does not export createReproducePort()`);
  }
  return (factory as () => ReproducePort)();
}

function parseCommandLine(argv: readonly string[]): { name: string; integrityOnly: boolean; clone: string | null } {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      "integrity-only": { type: "boolean", default: false },
      clone: { type: "string" },
    },
  });
  const [name, ...extra] = positionals;
  if (name === undefined || extra.length > 0) {
    throw new UsageError(USAGE);
  }
  return { name, integrityOnly: values["integrity-only"] === true, clone: values.clone ?? null };
}

function freshWorkDir(id: string): string {
  const dir = resolveInWorkspace(workRoot(), `verify-${id.slice(0, 12)}-${Date.now()}`);
  const problem = workDirProblem(dir);
  if (problem !== null) {
    throw new UsageError(problem);
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function main(): Promise<number> {
  const args = parseCommandLine(process.argv.slice(2));
  const root = repositoryRoot();
  const certDir = findCertificateDir(args.name, [workRoot(), join(root, "certificates")]);
  if (certDir === null) {
    throw new UsageError(`No certificate named ${JSON.stringify(args.name)} (looked in the work root and certificates/).`);
  }
  const existingClone = args.clone === null ? null : resolveInWorkspace(workRoot(), args.clone);
  let port: ReproducePort | null = null;
  let workDir: string | null = null;
  if (!args.integrityOnly) {
    port = await loadPort(root);
    const doc = loadCertificate(certDir);
    workDir = typeof doc === "string" ? null : freshWorkDir(doc.certificate_id);
  }
  const report = await verifyCertificate(certDir, { integrityOnly: args.integrityOnly, port, workDir, existingClone });
  process.stdout.write(formatReport(report));
  return report.exitCode;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const usage = error instanceof UsageError || error instanceof WorkspacePathError;
    console.error(error instanceof Error ? error.message : String(error));
    if (usage) {
      console.error(USAGE);
    }
    process.exitCode = usage ? 2 : 1;
  },
);
