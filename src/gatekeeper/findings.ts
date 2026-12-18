/**
 * Deciding what a SonarQube result means for a class head. Only SonarQube's own findings are used: a finding is
 * actionable when it is an open issue of the class's test file on the pull request, and nothing else is ever made up.
 */
import { redactSecrets } from "../env.js";
import type { SonarCondition, SonarIssue, SonarOutcome } from "./sonar.js";

export interface Classification {
  /** Open issues in the class's test file: the Writer can fix these. */
  readonly actionable: readonly SonarIssue[];
  /** Everything else: other files, or a component that is not the test file. */
  readonly other: readonly SonarIssue[];
}

export function classifyIssues(issues: readonly SonarIssue[], project: string, testPath: string): Classification {
  const component = `${project}:${testPath}`;
  return {
    actionable: issues.filter((i) => i.component === component),
    other: issues.filter((i) => i.component !== component),
  };
}

export type Decision =
  | { readonly next: "externalize" }
  | { readonly next: "correct"; readonly feedback: readonly string[] }
  | { readonly next: "conclude"; readonly blocker: string };

function failedConditions(conditions: readonly SonarCondition[]): string {
  const failed = conditions.filter((c) => c.status === "ERROR").map((c) => `${c.metric} ${c.actual ?? "?"} (limit ${c.threshold ?? "?"})`);
  return failed.length === 0 ? "no failing condition was reported" : failed.join(", ");
}

const MAX_FEEDBACK = 20;

/** One line per actionable finding, for the Writer's correction round. */
export function findingFeedback(actionable: readonly SonarIssue[]): string[] {
  return actionable.slice(0, MAX_FEEDBACK).map((i) => {
    const where = i.line === null ? "" : ` line ${i.line}`;
    return redactSecrets(`SonarQube ${i.rule} (${i.severity})${where}: ${i.message}`);
  });
}

/**
 * The next step after a conclusive SonarQube result.
 *
 * Stage 1 (the first head): a passing gate without actionable issues is ready; actionable issues go to one correction
 * round; a failing gate without any actionable issue has an unclear cause and holds the batch.
 * Stage 2 (after the one correction round): a passing gate is ready; anything else holds the batch.
 */
export function decide(stage: 1 | 2, result: SonarOutcome, project: string, testPath: string): Decision {
  const { actionable } = classifyIssues(result.issues, project, testPath);
  if (stage === 2) {
    return result.status === "OK"
      ? { next: "externalize" }
      : { next: "conclude", blocker: `the SonarQube gate still fails after the correction round (${failedConditions(result.conditions)}); the batch is held` };
  }
  if (actionable.length > 0) return { next: "correct", feedback: findingFeedback(actionable) };
  if (result.status === "OK") return { next: "externalize" };
  return { next: "conclude", blocker: `the SonarQube gate fails but no open issue is in ${testPath} (${failedConditions(result.conditions)}); the cause is unclear and the batch is held` };
}
