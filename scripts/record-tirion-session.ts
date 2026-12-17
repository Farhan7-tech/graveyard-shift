import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { buildTirionSessionRecord, hasSession, toJsonLine } from "../src/evidence/tirion-session.js";

const OUTPUT = "evidence/tirion-sessions.jsonl";

function main(): number {
  const { values } = parseArgs({
    options: {
      task: { type: "string" },
      started: { type: "string" },
      finished: { type: "string" },
      files: { type: "string", default: "" },
    },
  });
  if (!values.task || !values.started || !values.finished) {
    console.error(
      "usage: record-tirion-session --task <label> --started <ISO UTC> --finished <ISO UTC> --files <a,b> < result.json",
    );
    return 2;
  }
  // The Tirion result JSON arrives on standard input, so no argument reaches the filesystem.
  const parsed: unknown = JSON.parse(readFileSync(0, "utf8"));
  const record = buildTirionSessionRecord(parsed, {
    task: values.task,
    started: values.started,
    finished: values.finished,
    files: (values.files ?? "").split(","),
  });
  const existing = existsSync(OUTPUT) ? readFileSync(OUTPUT, "utf8") : "";
  if (hasSession(existing, record.session_id)) {
    console.error(`duplicate session_id, refusing to append: ${record.session_id}`);
    return 1;
  }
  mkdirSync(dirname(OUTPUT), { recursive: true });
  appendFileSync(OUTPUT, toJsonLine(record) + "\n");
  console.log(`recorded session ${record.session_id}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
