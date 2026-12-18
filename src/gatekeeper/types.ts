/**
 * Shared types of the Gatekeeper: the per-class state it keeps and the summary the Gazette reads.
 */

export const SUMMARY_SCHEMA = "gs.gatekeeper.v1";

export type SonarStatus = "OK" | "ERROR" | "PENDING" | "MISSING" | "TIMEOUT";

/** A refusal or a failed safety rule: the Gatekeeper never works around it. */
export class GatekeeperError extends Error {
  override readonly name = "GatekeeperError";
}

/**
 * A blocker that a later run may clear on its own (SonarQube has not analysed the head yet, GitHub did not answer).
 * The step that raised it is retried when the campaign is run again; the blocker stays recorded meanwhile.
 */
export class TransientBlockerError extends Error {
  override readonly name = "TransientBlockerError";
}

export interface SummaryCertificate {
  readonly id: string;
  /**
   * True for the item's current certificate (the one whose final candidate commit is the class head), false once it
   * is superseded. It does not say whether the certificate is final or provisional: only certificate.json's
   * `provisional` does. Summaries written before this field was renamed say `final`.
   */
  readonly current: boolean;
  /** The certificate this one replaces, when it was reissued at a newer head. */
  readonly supersedes: string | null;
}

/** A certificate as the Gatekeeper tracks it: the summary fields plus where it lives. */
export interface ClassCertificate extends Omit<SummaryCertificate, "current"> {
  /** Persisted in the class state files: true for the current certificate, not a statement about `provisional`. */
  readonly final: boolean;
  readonly itemId: string;
  /** Directory relative to the state directory. */
  readonly dir: string;
  /** The final candidate commit the certificate states. */
  readonly commit: string;
}

export interface SonarSummary {
  readonly status: SonarStatus;
  readonly analysisDate: string | null;
  readonly url: string | null;
}

export interface PullRequestRef {
  readonly number: number;
  readonly url: string;
}

/** Everything one class workflow knows, copied forward from step to step. */
export interface ClassState {
  readonly className: string;
  /** Simple name (display only; two classes in different packages can share it). */
  readonly class: string;
  readonly testPath: string;
  readonly branch: string;
  readonly base: string;
  readonly head: string;
  /** Work item ids of the accepted tests of the class, oldest first. */
  readonly items: readonly string[];
  readonly pr: PullRequestRef | null;
  readonly sonar: SonarSummary;
  readonly correctionRounds: number;
  readonly blocker: string | null;
  readonly certificates: readonly ClassCertificate[];
  /** Set by `gatekeeper --revalidate-class` in a post-run copy: the class was rechecked and its certificates reissued, nothing published. */
  readonly revalidated?: Revalidated;
}

/** What a post-run revalidation records on the class state. */
export interface Revalidated {
  readonly at: string;
  readonly publication: "not performed";
}

export interface GatekeeperSummaryClass {
  readonly class: string;
  /** Fully qualified name: the key of the entry. Summaries written before it was added lack it. */
  readonly className: string;
  readonly branch: string;
  readonly head: string;
  readonly pr: PullRequestRef | null;
  readonly sonar: SonarSummary;
  readonly correctionRounds: number;
  readonly blocker: string | null;
  readonly certificates: readonly SummaryCertificate[];
}

export interface GatekeeperSummary {
  readonly schema: typeof SUMMARY_SCHEMA;
  readonly campaign: string;
  readonly generatedAt: string;
  readonly classes: readonly GatekeeperSummaryClass[];
}
