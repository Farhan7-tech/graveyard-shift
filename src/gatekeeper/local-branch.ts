/**
 * The class branch in the local clone. It keeps the class head reachable and is only ever created or moved forward from
 * the commit the Gatekeeper expects; anything else is a conflict and a blocker.
 */
import { runGit } from "../pipeline/git.js";
import { GitRepo } from "../workflow/git-ref.js";
import type { ItemContext } from "../workflow/step-runner.js";
import type { GatekeeperDeps } from "./state.js";
import { GatekeeperError, type ClassState } from "./types.js";

/**
 * Points refs/heads/<branch> of the local clone at `commit`: created when absent, moved when it is at `previous`,
 * left alone when it is already there. Recorded as an effect (intended, then confirmed).
 */
export async function ensureLocalBranch(ctx: ItemContext, deps: GatekeeperDeps, state: ClassState, commit: string, previous: string | null): Promise<void> {
  const s = deps.settings;
  const ref = `refs/heads/${state.branch}`;
  const key = `git-branch:${ref}@${commit}`;
  ctx.ledger.recordEffectIntended(ctx.fence, key, "git-branch");
  ctx.log.append("effect.intended", { kind: "git-branch", ref, commit }, ctx.item.id);
  const repo = new GitRepo(s.targetRepo, s.hooksDir);
  const current = await repo.readRef(ref);
  if (current === commit) {
    ctx.log.append("effect.reused", { kind: "git-branch", ref, commit }, ctx.item.id);
  } else if (current === undefined) {
    if (!(await repo.createRef(ref, commit))) throw new GatekeeperError(`${ref} could not be created.`);
    ctx.log.append("effect.created", { kind: "git-branch", ref, commit }, ctx.item.id);
  } else if (current === previous) {
    const moved = await runGit(s.targetRepo, s.hooksDir, ["update-ref", "--", ref, commit, current]);
    if (moved.code !== 0) throw new GatekeeperError(`${ref} could not be moved to ${commit}.`);
    ctx.log.append("effect.created", { kind: "git-branch", ref, commit, from: current }, ctx.item.id);
  } else {
    throw new GatekeeperError(`${ref} already points to ${current}, not to ${previous ?? "nothing"}; leaving it alone.`);
  }
  ctx.ledger.confirmEffect(ctx.fence, key, `${ref}@${commit}`);
  ctx.log.append("effect.confirmed", { kind: "git-branch", ref, commit }, ctx.item.id);
}
