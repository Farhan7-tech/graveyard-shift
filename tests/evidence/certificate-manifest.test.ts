import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCertificate, writeCertificate, type BuiltCertificate } from "../../src/certificate/certificate.js";
import { certificateManifest } from "../../scripts/lib/certificate-manifest.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { ADDITIONAL_MUTATION, CLAIMED_MUTATION, FINAL_COMMIT, makeInput, makeInputWithAdditional } from "../certificate/fixture.js";

let stateDir: string;
let root: string;

beforeEach(() => {
  root = makeTempDir("manifest");
  stateDir = join(root, "state");
});
afterEach(() => removeDir(root));

function put(dir: string, built: BuiltCertificate): string {
  const certDir = join(stateDir, "certificates", dir);
  writeCertificate(certDir, built);
  return certDir;
}

describe("certificateManifest", () => {
  it("lists one entry per certificate directory, sorted, with the facts of each", () => {
    const original = buildCertificate(makeInput());
    const reissued = buildCertificate(
      makeInputWithAdditional({
        item: "wi_2",
        external: { state: "recorded", sonarProject: "gs-calc", pullRequest: 7, analysis: "AX1", head: FINAL_COMMIT, status: "OK", checkedAt: "2026-12-17T12:00:00Z", url: null },
      }),
    );
    const dirB = put("wi_b", reissued);
    const dirA = put("wi_a", original);
    mkdirSync(join(stateDir, "certificates", "wi_empty"), { recursive: true });
    writeFileSync(
      join(stateDir, "run.jsonl"),
      [
        { event: "certificate.reissued", id: "f".repeat(64), supersedes: "e".repeat(64) },
        { event: "certificate.reissued", id: reissued.certificateId, supersedes: original.certificateId },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
    const logBefore = readFileSync(join(stateDir, "run.jsonl"));

    const manifest = certificateManifest(stateDir);

    expect(manifest.map((e) => e.dir)).toEqual(["wi_a", "wi_b", "wi_empty"]);
    const [a, b, empty] = manifest;
    expect(a).toMatchObject({
      certificate_id: original.certificateId,
      provisional: true,
      clusterClass: "org.example.Calc",
      clusterMethod: "atLeastTen",
      finalCandidateCommit: FINAL_COMMIT,
      claimedKillKeys: [CLAIMED_MUTATION.key],
      additionalKillKeys: [],
      supersedes: null,
      external: { state: "unavailable", status: null, head: null, pullRequest: null },
      certificateJsonSha256: createHash("sha256").update(readFileSync(join(dirA, "certificate.json"))).digest("hex"),
    });
    expect(a?.artifactCount).toBe(original.document.body.artifacts.length);
    expect(a?.artifactBytes).toBe(original.document.body.artifacts.reduce((sum, art) => sum + statSync(join(dirA, ...art.path.split("/"))).size, 0));
    expect(b).toMatchObject({
      certificate_id: reissued.certificateId,
      provisional: false,
      additionalKillKeys: [ADDITIONAL_MUTATION.key],
      supersedes: original.certificateId,
      external: { state: "recorded", status: "OK", head: FINAL_COMMIT, pullRequest: 7 },
    });
    expect(b?.certificateJsonSha256).toBe(createHash("sha256").update(readFileSync(join(dirB, "certificate.json"))).digest("hex"));
    expect(empty).toMatchObject({ dir: "wi_empty", certificate_id: null, artifactCount: 0, problem: "no certificate.json" });

    // Read-only: the log is untouched.
    expect(readFileSync(join(stateDir, "run.jsonl")).equals(logBefore)).toBe(true);
  });

  it("works for a state without run.jsonl or without certificates", () => {
    expect(certificateManifest(stateDir)).toEqual([]);
    put("wi_1", buildCertificate(makeInput()));
    expect(certificateManifest(stateDir)).toHaveLength(1);
    expect(certificateManifest(stateDir)[0]?.supersedes).toBeNull();
  });
});
