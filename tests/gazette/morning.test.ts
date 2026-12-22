import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateGazette, renderGazette } from "../../src/gazette/generate.js";
import { makeTempDir, removeDir } from "../helpers/fixture.js";
import { GATEKEEPER_SUMMARY, populate, StateBuilder, twoRuns } from "./fixture.js";

let root: string;
let stateDir: string;
const render = () => renderGazette({ stateDir, stateName: "state" });
beforeEach(() => {
  root = makeTempDir("morning");
  stateDir = join(root, "state");
});
afterEach(() => removeDir(root));

function fixture() {
  const b = new StateBuilder(stateDir);
  const { parkedItem } = populate(b);
  b.writeLog(twoRuns(parkedItem));
  const pass = GATEKEEPER_SUMMARY.classes[0]!;
  b.writeGatekeeper({ ...GATEKEEPER_SUMMARY, classes: [
    pass, { ...pass, class: "Blocked", blocker: "missing evidence", pr: { number: 8 } },
    { ...pass, class: "Fail", sonar: { status: "ERROR" }, pr: { number: 9 } },
    { ...pass, class: "Waiting", sonar: null, pr: null },
  ] });
  b.close();
}

it("opens both editions with passing drafts only, named holds, incidents, provisional coverage and working links", () => {
  fixture();
  const { html, markdown, brief } = render();
  for (const page of [html, markdown]) {
    const first = page.split("At a glance")[0]!;
    for (const word of ["What to review this morning", "Run finished", "#7", "Blocked", "Fail", "Waiting",
      "1 parked item", "0 covered by final certificates", "1 provisional only", "Incidents"]) expect(first).toContain(word);
    expect(first).toContain("1 non-passing gate");
    expect(first).toContain("All actions");
    expect(first.slice(first.indexOf("What to review"))).not.toMatch(/#8|#9/);
    expect(page).toContain("Full action list");
  }
  expect(brief).toContain("1 draft #7");
  expect(brief).not.toContain("missing evidence");
  expect(markdown).toContain("(#gate-and-pull-requests)");
  expect(html).toContain('href="#gate"');
});

it("does not imply a clean run or invent evidence links from empty state", () => {
  new StateBuilder(stateDir).close();
  const { markdown, brief } = render();
  expect(brief).toContain("Run status unknown");
  expect(brief).toContain("Gatekeeper summary absent");
  expect(brief).toContain("split unknown");
  expect(markdown.split("## At a glance")[0]).not.toMatch(/#agent-timeline|#certificates|#featured-case/);
});

it("refuses to attribute another campaign’s gate results to this run", () => {
  const b = new StateBuilder(stateDir);
  b.writeGatekeeper({ ...GATEKEEPER_SUMMARY, campaign: "other-run" });
  b.close();
  expect(render).toThrow(/different campaign/);
});

it("reads the real public ISIN certificate and compares its archived PIT results", () => {
  const b = new StateBuilder(stateDir);
  const id = "wi_8a63dc648dc3f429";
  b.addAccepted(id, "ISINValidatorGraveyardTest.java", "org.apache.commons.validator.routines.ISINValidator");
  b.close();
  cpSync(join("certificates", "official-20261218", id), join(stateDir, "certificates", id), { recursive: true });
  const { html, markdown } = render();
  for (const page of [html, markdown]) {
    const top = page.split("At a glance")[0]!;
    expect(top).toContain("2 generated tests");
    expect(top).toContain("5/13 → 12/13 caught");
    expect(top).toContain("7 covered by final certificates");
    expect(top).toContain(`certificates/${id}/certificate.md`);
    expect(top).toContain("#featured-case");
  }
});

// Exercise the real VPS wrapper, Gazette command and SQLite inputs. Never run crew, Gatekeeper or network.
describe.skipIf(process.platform !== "linux")("VPS completion with a mock Discord transport", () => {
  const posts = () => {
    const path = join(root, "posts");
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
  };
  beforeEach(() => {
    fixture();
    mkdirSync(join(root, ".config/graveyard-shift"), { recursive: true });
    writeFileSync(join(root, ".config/graveyard-shift/discord.key"), "https://discord.com/api/webhooks/123/mock-only", { mode: 0o600 });
    writeFileSync(join(root, "npm"), `#!/bin/bash
case "$3" in
crew) exit "$CREW_RESULT";;
gazette) shift 4; exec "$NODE" --import tsx --import "$HOME/mock.mjs" scripts/gazette.ts "$@";;
*) exit 100;;
esac
`, { mode: 0o700 });
    writeFileSync(join(root, "npx"), '#!/bin/bash\nexit "$GATE_RESULT"\n', { mode: 0o700 });
    writeFileSync(join(root, "mock.mjs"), `
      import { appendFileSync, existsSync } from "node:fs";
      let calls = 0;
      globalThis.fetch = async (url, init) => {
        const home = process.env.HOME;
        if (!["html","md"].every(ext => existsSync(home + "/state/gazette." + ext))) throw Error("before writes");
        if (!url.endsWith("?wait=true") || init.redirect !== "error" || !init.signal) throw Error("unsafe");
        appendFileSync(home + "/posts", init.body + "\\n");
        if (process.env.REPLY === "lost") throw Error(url);
        const status = Number(process.env.REPLY.split(",")[calls++]);
        return new Response(null, { status, headers: { "retry-after": "0" } });
      };
    `);
  });
  function run(extra: Record<string, string> = {}, exit = 0) {
    const result = spawnSync("bash", ["deploy/vps/run-campaign.sh"], { encoding: "utf8", timeout: 15000,
      env: { HOME: root, GRAVEYARD_WORK_ROOT: root, PATH: root + ":" + process.env["PATH"], NODE: process.execPath,
        CAMPAIGN: "camp-1", STATE: "state", TARGET: "mock", BASELINE: "fresh", LIMIT_USD: "1", CREW_RESULT: "0",
        GATE_RESULT: "0", GAZETTE_NOTIFY: "discord", REPLY: "200", ...extra } });
    const log = result.stdout + result.stderr;
    expect(log).not.toMatch(/mock-only|api\/webhooks/);
    expect(result.error, "mock VPS wrapper subprocess failed").toBeUndefined();
    expect(result.status, log).toBe(exit);
    return log;
  }

  it("leaves delivery off by default", () => {
    const log = run({ GAZETTE_NOTIFY: "" });
    expect(log).toContain("gazette exited with 0");
    expect(log).not.toContain("delivery:");
    for (const ext of ["md", "html"]) expect(existsSync(join(stateDir, "gazette." + ext))).toBe(true);
    expect(posts()).toHaveLength(0);
  }, 20000);
  it("skips delivery when a campaign is busy even with existing reports", () => {
    generateGazette({ stateDir, stateName: "state" });
    const log = run({ CREW_RESULT: "3" }, 3);
    expect(log).toContain("gatekeeper is skipped");
    expect(log).not.toContain("delivery:");
    expect(posts()).toHaveLength(0);
  }, 20000);
  it("skips delivery on report generation failure", () => {
    generateGazette({ stateDir, stateName: "state" });
    const log = run({ STATE: "missing" });
    expect(log).toContain("gazette exited with 2");
    expect(log).not.toContain("delivery:");
    expect(posts()).toHaveLength(0);
  }, 20000);
  it("posts after both writes and suppresses a resumed pass even when print time changes", () => {
    const options = { CREW_RESULT: "1", GATE_RESULT: "1", GAZETTE_REPORT_URL: "https://reports.example.org/shift" };
    expect(run(options)).toContain("delivery: sent");
    expect(run(options)).toContain("delivery: already sent");
    expect(posts()).toHaveLength(1);
    const payload = JSON.parse(posts()[0]!);
    expect(payload.allowed_mentions.parse).toEqual([]);
    expect(payload.content).toContain("Gatekeeper exit 1");
    expect(payload.content).toContain("1 provisional only");
    expect(payload.content).toContain("<https://reports.example.org/shift>");
  }, 20000);
  it("bounds retries, preserves files and retries a rejected delivery on the next invocation", () => {
    expect(run({ REPLY: "429,429,200" })).toContain("delivery: failed");
    expect(posts()).toHaveLength(2);
    for (const ext of ["md", "html"]) expect(readFileSync(join(stateDir, "gazette." + ext), "utf8")).toContain("What to review");
    expect(run({ GAZETTE_REPORT_URL: "https://host.example/path?token=private" })).toContain("delivery: sent");
    expect(posts()).toHaveLength(3);
    expect(posts().join("")).not.toMatch(/https:|mock-only|private/);
  }, 20000);
  it("fails closed on an exposed key and keeps local files", () => {
    chmodSync(join(root, ".config/graveyard-shift/discord.key"), 0o644);
    expect(run()).toContain("delivery: failed");
    expect(posts()).toHaveLength(0);
    expect(existsSync(join(stateDir, "gazette.html"))).toBe(true);
  }, 20000);
  it("bounds a successful rate-limit retry and sends a usable summary without a URL", () => {
    expect(run({ REPLY: "429,200" })).toContain("delivery: sent");
    expect(posts()).toHaveLength(2);
    expect(posts()[1]).toBe(posts()[0]);
    expect(JSON.parse(posts()[1]!).content).toContain("1 draft #7");
    expect(posts()[1]).not.toContain("https:");
  }, 20000);
  it("reserves a server failure with an ambiguous outcome", () => {
    expect(run({ REPLY: "503" })).toContain("delivery: pending or uncertain");
    expect(run()).toContain("delivery: pending or uncertain");
    expect(posts()).toHaveLength(1);
  }, 20000);
  it("keeps an uncertain send reserved when the network drops and never prints the exception", () => {
    expect(run({ REPLY: "lost" })).toContain("delivery: pending or uncertain");
    expect(run()).toContain("delivery: pending or uncertain");
    expect(posts()).toHaveLength(1);
  }, 20000);
});
