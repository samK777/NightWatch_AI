/**
 * Writes the Morning Security Report for one run (src/audit/reporter.ts).
 *
 *   node scripts/morning-report.ts --run-id my-run [--state .e2e/state] [--runs runs] [--out reports]
 *
 * --out defaults to NIGHTWATCH_REPORTS_DIR from the environment or .env, else "reports".
 * Every folder must be inside the current directory (the project root); anything else is refused.
 */
import { parseArgs } from "node:util";
import { loadAuditConfig, loadDotEnv } from "../src/audit/config.ts";
import { ReportPathError, writeReport } from "../src/audit/reporter.ts";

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

let out: ReturnType<typeof writeReport>;
try {
  out = writeReport({ runId, stateDir: values.state!, runsDir: values.runs!, reportsDir: values.out ?? cfg.reportsDir });
} catch (e) {
  if (!(e instanceof ReportPathError)) throw e;
  console.error(`every folder must be inside the project root: ${e.message}`);
  process.exit(2);
}
const { report, markdownPath } = out;
try {
  const { writePdf } = await import("../src/audit/report-pdf.ts");
  console.log(`Morning Report PDF: ${await writePdf(report, values.state!, values.runs!, markdownPath)}`);
} catch (err) {
  console.warn(`PDF unavailable; Markdown and JSON retained: ${err instanceof Error ? err.message : String(err)}`);
}
const c = report.counts;
console.log(`${markdownPath}: ${c.total} findings, ${c.pr_opened} PRs ready, ${c.needs_human} need a human, ${c.unfinished} unfinished`);
