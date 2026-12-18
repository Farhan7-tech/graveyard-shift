/**
 * Which classes the Gatekeeper publishes: the classes with accepted tests, each with its chain of commits and its head.
 *
 * The crew's accepted items of one class are plumbing commits in the local clone, each on top of the previous one, all
 * writing the same new test file. The head is the newest; base to head must change exactly that one file.
 */
import { createHash } from "node:crypto";
import { compareCodeUnits } from "../compare.js";
import { runGit } from "../pipeline/git.js";
import type { AcceptedTest, OutcomesStore } from "../pipeline/outcomes.js";

export interface ClassPlan {
  readonly className: string;
  /** Simple name of the class, used in branch names and the summary. */
  readonly simple: string;
  readonly testPath: string;
  readonly base: string;
  /** The newest accepted commit of the class. */
  readonly head: string;
  readonly branch: string;
  /** Work item ids of the accepted tests, oldest first. */
  readonly itemIds: readonly string[];
  /** Commits of the accepted tests, oldest first. */
  readonly commits: readonly string[];
  /** Why the class cannot be published, or null. */
  readonly problem: string | null;
}

export interface PlanInput {
  readonly store: Pick<OutcomesStore, "acceptedTests">;
  readonly campaign: string;
  readonly repo: string;
  readonly hooksDir: string;
  readonly base: string;
}

export function simpleClassName(className: string): string {
  const last = className.slice(className.lastIndexOf(".") + 1);
  return (last.split("$")[0] ?? last).replaceAll(/[^A-Za-z0-9_-]/g, "-");
}

/** graveyard/<campaign>/<Class>-<hash8 of base and class>. */
export function branchName(campaign: string, base: string, className: string): string {
  const hash = createHash("sha256").update(`${base}\n${className}`).digest("hex").slice(0, 8);
  return `graveyard/${campaign}/${simpleClassName(className)}-${hash}`;
}

async function parentsOf(input: PlanInput, commit: string): Promise<string[] | null> {
  const result = await runGit(input.repo, input.hooksDir, ["rev-list", "--parents", "-n", "1", commit]);
  if (result.code !== 0) return null;
  return result.stdout.trim().split(" ").slice(1);
}

async function chainProblem(input: PlanInput, group: readonly AcceptedTest[]): Promise<string | null> {
  let expected = input.base;
  for (const test of group) {
    const parents = await parentsOf(input, test.commit);
    if (parents === null) return `the accepted commit ${test.commit} does not exist in the local clone`;
    if (parents.length !== 1 || parents[0] !== expected) return `the accepted commit ${test.commit} is not on top of ${expected}`;
    expected = test.commit;
  }
  return null;
}

async function diffProblem(input: PlanInput, head: string, testPath: string): Promise<string | null> {
  const result = await runGit(input.repo, input.hooksDir, ["diff", "--name-only", "--no-renames", input.base, head]);
  if (result.code !== 0) return `git could not compare the base with ${head}`;
  const files = result.stdout.split("\n").filter((l) => l !== "");
  return files.length === 1 && files[0] === testPath ? null : `base to head changes ${files.join(", ") || "nothing"}; only ${testPath} is allowed`;
}

async function planGroup(input: PlanInput, testPath: string, group: readonly AcceptedTest[]): Promise<ClassPlan> {
  const classNames = [...new Set(group.map((t) => t.className))];
  const className = classNames[0] ?? "";
  const last = group[group.length - 1];
  const head = last?.commit ?? input.base;
  const problem =
    classNames.length === 1 ? ((await chainProblem(input, group)) ?? (await diffProblem(input, head, testPath))) : `the test file ${testPath} is shared by ${classNames.join(", ")}`;
  return {
    className,
    simple: simpleClassName(className),
    testPath,
    base: input.base,
    head,
    branch: branchName(input.campaign, input.base, className),
    itemIds: group.map((t) => t.itemId),
    commits: group.map((t) => t.commit),
    problem,
  };
}

/** A plan for every class with accepted tests, in a stable order. */
export async function planClasses(input: PlanInput): Promise<ClassPlan[]> {
  const groups = new Map<string, AcceptedTest[]>();
  for (const test of [...input.store.acceptedTests(input.campaign)].sort((a, b) => a.seq - b.seq)) {
    groups.set(test.testPath, [...(groups.get(test.testPath) ?? []), test]);
  }
  const plans: ClassPlan[] = [];
  for (const [testPath, group] of groups) plans.push(await planGroup(input, testPath, group));
  return plans.sort((a, b) => compareCodeUnits(a.className, b.className));
}
