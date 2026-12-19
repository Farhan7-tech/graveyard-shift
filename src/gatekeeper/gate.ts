/**
 * The SonarQube part of a class workflow: wait for an analysis of the exact head, decide what its result means, and on
 * a passing gate write the external block into the certificates at the head.
 *
 * A result that is not conclusive (no analysis, an analysis of another commit, no gate yet, time out) is recorded as a
 * blocker and never as readiness; it also fails the step so that the next run waits for SonarQube again.
 */
import { join } from "node:path";
import { recordedExternal, writeExternalBlock } from "../certificate/external.js";
import type { JsonObject } from "../json.js";
import { toJson } from "../pipeline/nodes.js";
import { loadStepOutput, type ItemContext } from "../workflow/step-runner.js";
import { decide } from "./findings.js";
import { waitForAnalysis, type SonarOutcome } from "./sonar.js";
import { blocked, classStep, clip, persist, type GatekeeperDeps } from "./state.js";
import { GatekeeperError, TransientBlockerError } from "./types.js";

export function sonarNode(ctx: ItemContext, deps: GatekeeperDeps, stage: 1 | 2): Promise<JsonObject> {
  return classStep(ctx, deps, stage === 1 ? "sonar" : "sonar_fix", async (prev) => {
    if (prev.pr === null) throw new GatekeeperError("There is no pull request to wait for SonarQube on.");
    const outcome = await waitForAnalysis({
      client: deps.sonar,
      project: deps.config.sonarProject,
      pullRequest: prev.pr.number,
      head: prev.head,
      timeoutMs: deps.sonarTimeoutMs,
      pollMs: deps.sonarPollMs,
      now: () => deps.now().getTime(),
      sleep: deps.sleep,
    });
    const sonar = { status: outcome.status, analysisDate: outcome.analysisDate, url: outcome.url };
    if (outcome.status !== "OK" && outcome.status !== "ERROR") {
      const state = { ...prev, sonar, blocker: clip(outcome.detail ?? `SonarQube result ${outcome.status}`) };
      persist(ctx, deps, state);
      ctx.log.append("gatekeeper.sonar_blocked", { status: outcome.status, head: prev.head, detail: state.blocker }, ctx.item.id);
      throw new TransientBlockerError(state.blocker);
    }
    return { next: stage === 1 ? "decide" : "decide_fix", state: { ...prev, sonar }, extra: { sonar: toJson(outcome) } };
  });
}

export function decideNode(ctx: ItemContext, deps: GatekeeperDeps, stage: 1 | 2): Promise<JsonObject> {
  return classStep(ctx, deps, stage === 1 ? "decide" : "decide_fix", (prev) => {
    const outcome = loadStepOutput(ctx, stage === 1 ? "sonar" : "sonar_fix")["sonar"] as unknown as SonarOutcome;
    const decision = decide(stage, outcome, deps.config.sonarProject, prev.testPath);
    ctx.log.append("gatekeeper.decision", { stage, next: decision.next, issues: outcome.issues.length, gate: outcome.status }, ctx.item.id);
    if (decision.next === "conclude") return Promise.resolve(blocked(prev, decision.blocker));
    if (decision.next === "correct") return Promise.resolve({ next: "correct", state: prev, extra: { feedback: [...decision.feedback] } });
    return Promise.resolve({ next: "externalize", state: prev });
  });
}

/** Records the passing gate in every certificate at the head. */
export function externalizeNode(ctx: ItemContext, deps: GatekeeperDeps): Promise<JsonObject> {
  return classStep(ctx, deps, "externalize", (prev) => {
    const outcome = loadStepOutput(ctx, prev.correctionRounds === 0 ? "sonar" : "sonar_fix")["sonar"] as unknown as SonarOutcome;
    if (outcome.status !== "OK" || prev.pr === null) throw new GatekeeperError("The external block is only written for a passing gate.");
    const external = recordedExternal({
      sonarProject: deps.config.sonarProject,
      pullRequest: prev.pr.number,
      analysisDate: outcome.analysisDate,
      head: prev.head,
      status: outcome.status,
      checkedAt: deps.now().toISOString(),
      url: outcome.url,
    });
    for (const certificate of prev.certificates.filter((c) => c.final)) {
      writeExternalBlock(join(ctx.stateDir, certificate.dir), external);
      ctx.log.append("certificate.external", { id: certificate.id, head: prev.head, status: outcome.status }, ctx.item.id);
    }
    return Promise.resolve({ next: "conclude", state: prev });
  });
}
