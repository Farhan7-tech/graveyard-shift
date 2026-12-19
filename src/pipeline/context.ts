/**
 * Shared types of the mutation crew: its settings, its dependencies and the payload of a work item.
 */
import type { ModelProvider } from "@future-agi/omega-core";
import type { Cluster, SourceDoc } from "../contracts.js";
import type { PhaseResult, RunPhaseInput } from "../verify/docker.js";
import type { PitMutation } from "../pit/parse.js";
import type { TargetConfig } from "../pit/target.js";
import type { TirionRunner } from "../writer/tirion-writer.js";
import type { VerifierGit } from "../verify/verifier.js";
import type { CostRecorder } from "./costs.js";
import type { ItemDisposition, OutcomesStore } from "./outcomes.js";

/** Facts about the verifier image that a certificate states. */
export interface VerifierFacts {
  /** Image id the phases run in. */
  readonly imageId: string;
  readonly baseImageDigest: string;
  readonly jdk: string;
  readonly maven: string;
  readonly pit: string;
  readonly junitPlugin: string;
  readonly mutators: string;
  readonly dockerfile: string;
  readonly jobScript: string;
}

export interface CrewSettings {
  readonly campaignId: string;
  /** Absolute state directory. */
  readonly stateDir: string;
  /** Absolute path of the local clone of the target. Only read, plus new objects and refs. */
  readonly targetRepo: string;
  /** Empty directory used as core.hooksPath. */
  readonly hooksDir: string;
  readonly target: TargetConfig;
  readonly verifier: VerifierFacts;
  /** Tests the target's own suite runs at the base commit. */
  readonly baselineTestCount: number;
  /** 1 to 3. */
  readonly maxRounds: number;
  readonly triagerModel: string;
  readonly auditorModel: string;
  /**
   * The provider's capability flag: true when the Triager's route carries real tool calls (the API route). False
   * (the Claude CLI route) gives the Triager a complete evidence packet and no tool.
   */
  readonly triagerTools: boolean;
  /** Hard cap and reservation of one Triager call. */
  readonly triageCallUsd: number;
  /** Hard cap and reservation of the Auditor's call. */
  readonly auditCallUsd: number;
  /** Amount reserved for one Writer round. */
  readonly writerRoundUsd: number;
  readonly writerTimeoutSeconds: number;
}

export interface CrewDeps {
  readonly settings: CrewSettings;
  readonly store: OutcomesStore;
  readonly costs: CostRecorder;
  /** Mutations of the baseline report. */
  readonly baselineMutations: readonly PitMutation[];
  /** The evidence for a class: its source, Javadoc, comments, existing tests and the locked references. */
  readonly corpus: (className: string) => Promise<readonly SourceDoc[]>;
  readonly git: VerifierGit;
  readonly runPhase: (input: RunPhaseInput) => Promise<PhaseResult>;
  /** Test seam: replaces the real Tirion process. */
  readonly tirionRunner?: TirionRunner | undefined;
  readonly tirionPath?: string | undefined;
  readonly userSettingsPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** The durable Triager and Auditor providers of one work item. */
  readonly providers: (itemId: string) => ProviderPair;
  readonly now: () => Date;
  /** Test seam: is this process id alive? */
  readonly isProcessAlive: (pid: number) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
}

/** Payload of a work item: the cluster as the plan built it. */
export interface ClusterPayload {
  readonly kind: "cluster";
  readonly cluster: Cluster;
}

export interface ProviderPair {
  readonly triager: ModelProvider;
  readonly auditor: ModelProvider;
}

/** Disposition and reasons a decision step leaves for the last step to record. */
export interface Terminal {
  readonly disposition: ItemDisposition;
  readonly reasons: readonly string[];
}
