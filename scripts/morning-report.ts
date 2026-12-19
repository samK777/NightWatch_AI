/**
 * Writes the Morning Security Report for one run (src/audit/reporter.ts).
 *
 *   node scripts/morning-report.ts --run-id my-run [--state .e2e/state] [--runs runs] [--out reports]
 *
 * --out defaults to NIGHTWATCH_REPORTS_DIR from the environment or .env, else "reports".
 * Every folder must be inside the current directory (the project root); anything else is refused.
 */
import { resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { loadAuditConfig, loadDotEnv } from "../src/audit/config.ts";
import { writeReport } from "../src/audit/reporter.ts";

const { values } = parseArgs({
  options: {
    "run-id": { type: "string" },
    state: { type: "string", default: ".e2e/state" },
    runs: { type: "string", default: "runs" },
    out: { type: "string" },
  },
});
const runId = values["run-id"];
if (!runId) {
  console.error("usage: node scripts/morning-report.ts --run-id <id> [--state DIR] [--runs DIR] [--out DIR]");
  process.exit(2);
}
loadDotEnv();
const cfg = loadAuditConfig();

const root = resolve(process.cwd());
/** Absolute path of a folder argument, refused unless it stays inside the project root. */
function insideRoot(option: string, value: string): string {
  const abs = resolve(root, value);
  if (abs !== root && !abs.startsWith(root + sep)) {
    console.error(`--${option} must be a folder inside ${root}, got ${value}`);
    process.exit(2);
  }
  return abs;
}

const { report, markdownPath } = writeReport({
  runId,
  stateDir: insideRoot("state", values.state!),
  runsDir: insideRoot("runs", values.runs!),
  reportsDir: insideRoot("out", values.out ?? cfg.reportsDir),
});
const c = report.counts;
console.log(`${markdownPath}: ${c.total} findings, ${c.pr_opened} PRs ready, ${c.needs_human} need a human, ${c.unfinished} unfinished`);
