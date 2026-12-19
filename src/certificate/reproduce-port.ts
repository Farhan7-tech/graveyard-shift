/**
 * The narrow interface between certificate verification and the code that actually rebuilds the target in the
 * verifier container. `verify.ts` only depends on this file; the integration step connects it to the phase
 * runner and PIT verifier of `src/verify/`.
 *
 * The port reports what it OBSERVED. It never decides pass or fail: `verify.ts` compares the observations with
 * the certificate. A port that cannot observe something must throw, and the throw is a failed reproduction.
 */

/** One mutation of the cluster, identified the same way the baseline identifies it. */
export interface ReproduceMutation {
  readonly key: string;
  readonly className: string;
  readonly method: string;
  readonly descriptor: string;
  readonly mutator: string;
}

/** Everything the port needs. All paths are absolute and point at files the certificate archived. */
export interface ReproduceRequest {
  /** Empty directory the port may use for clones, build output and reports. */
  readonly workDir: string;
  readonly target: {
    readonly repository: string;
    readonly baseCommit: string;
    /** A local clone to reuse (fetch the base commit from it), or null to take a fresh clone of the repository. */
    readonly existingClone: string | null;
    /** The commit the certificate calls final. Its tree must equal the base checkout plus the archived patch. */
    readonly finalCandidateCommit: string;
  };
  /** Archived base-to-final patch. The port applies it with `git apply` to the checkout of the base commit. */
  readonly patchPath: string;
  /** Repository-relative path of the one test file the patch must touch. */
  readonly testPath: string;
  /** Production class under test, as PIT names it. */
  readonly targetClass: string;
  /** Simple name of the new test class, to recognise its test names in reports. */
  readonly testClassName: string;
  readonly verifier: {
    readonly dockerfilePath: string;
    readonly jobScriptPath: string;
    /** Recorded image id. The port reuses that image when present and builds from the Dockerfile otherwise. */
    readonly imageId: string;
    readonly baseImageDigest: string;
    /**
     * The tool versions the certificate recorded. An image that has to be rebuilt is built with THESE, never with the
     * local configuration. The two dependency versions are null for certificates that did not record them.
     */
    readonly pitVersion: string;
    readonly junitPluginVersion: string;
    readonly jdk: string;
    readonly maven: string;
    readonly commonsTextVersion: string | null;
    readonly commonsLang3Version: string | null;
    /** PIT threads and the class and test selection the certificate recorded; null for certificates that did not record them. */
    readonly threads: number | null;
    readonly targetClasses: readonly string[] | null;
    readonly targetTests: string | null;
  };
  readonly mutators: string;
  /** The exact commands the original verification ran, for the port to run again. */
  readonly commands: readonly string[];
  /** Every mutation of the cluster: claimed and remaining. */
  readonly mutations: readonly ReproduceMutation[];
}

export interface ObservedTestCounts {
  readonly testsRun: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly testNames: readonly string[];
}

export interface ObservedMutation {
  readonly key: string;
  /** The mutation status as PIT writes it, kept as plain text so this port needs no PIT parser. */
  readonly status: string;
  readonly killingTests: readonly string[];
}

export interface ReproduceObservation {
  /** Git tree hash of the production source after the patch was applied to the base checkout. */
  readonly productionTreeHash: string;
  /** Repository-relative paths the patch changed, from the applied checkout (`git status`), not from the patch text. */
  readonly changedFiles: readonly string[];
  /** sha256 of the test file in the patched checkout. */
  readonly patchedTestSha256: string;
  /** Git tree of the whole checkout after the patch was applied (`git write-tree`). */
  readonly patchedTreeHash: string;
  /** Tree of the certificate's final candidate commit, or null when that commit could not be obtained. */
  readonly finalCandidateTreeHash: string | null;
  /** Facts about the run the report should show, for example that the image was rebuilt with recorded versions. */
  readonly notes?: readonly string[];
  readonly imageId: string;
  /** True when the image was built from the archived Dockerfile instead of reusing the recorded one. */
  readonly imageRebuilt: boolean;
  /** The original phase: the new test run against unmodified production code. */
  readonly original: ObservedTestCounts;
  /** PIT on the class without the new test (the patch not applied). */
  readonly pitWithoutTest: readonly ObservedMutation[];
  /** PIT on the class with the new test. */
  readonly pitWithTest: readonly ObservedMutation[];
}

/**
 * Thrown by a port when the rebuild could not be carried out at all: Docker or Git missing or failing, the
 * network gone, a timeout, an image that could not be built. It is not a finding about the certificate, so
 * `verify.ts` reports REPRODUCED as "could not run" and never as reproduced or as a mismatch.
 */
export class ReproduceInfrastructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReproduceInfrastructureError";
  }
}

export interface ReproducePort {
  reproduce(request: ReproduceRequest): Promise<ReproduceObservation>;
}
