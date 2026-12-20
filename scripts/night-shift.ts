#!/usr/bin/env node
/**
 * Night-shift runner: findings JSON file -> FindingRecords -> runOmega() (validate, remediate, audit).
 *
 *   node scripts/night-shift.ts --findings findings.json            (or: node scripts/night-shift.ts findings.json)
 *        [--target <clone>] [--base-ref origin/main] [--worktrees DIR] [--state DIR] [--runs DIR] [--run-id ID]
 *        [--image IMG] [--test-command CMD] [--prepare-command CMD] [--junit-path P] [--tirion-bin BIN]
 *        [--timeout-ms N] [--sandbox-timeout-ms N] [--concurrency N] [--entry-point P ...] [--secret-env NAME ...]
 *        [--dotenv .env] [--dry-run]
 *
 * Every option also has an environment variable (see docs/night-shift.md). --dry-run converts the findings and
 * checks the settings but runs nothing and writes nothing. Exit code: 0 = run finished, 1 = a finding failed
 * unexpectedly (its saved state resumes on the next run), 2 = bad usage, input or settings.
 *
 * Never commits, pushes or opens a PR; never prints secret values.
 */
import { parseArgs } from "node:util";
import { loadDotEnv } from "../src/audit/config.ts";
import { ingestRecords, readFindingsFile } from "../src/ingest.ts";
import { NIGHT_SHIFT_CLI_OPTIONS, exitCodeFor, formatReport, resolveNightShiftConfig, runNightShift, writeSummary } from "../src/nightshift.ts";
import { redact } from "../src/runlog.ts";

const USAGE = "usage: node scripts/night-shift.ts --findings <file.json> [--target <clone>] [--dry-run] (see docs/night-shift.md)";

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({ options: NIGHT_SHIFT_CLI_OPTIONS, allowPositionals: true });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const findingsPath = values.findings ?? positionals[0];
  if (!findingsPath) {
    console.error(USAGE);
    return 2;
  }

  // .env fills only variables that are unset; its values are never printed, only how many were loaded.
  const loaded = loadDotEnv(values["dotenv"] ?? ".env");
  console.log(`# ${loaded.length} variable(s) loaded from ${values["dotenv"] ?? ".env"}`);

  const { options, problems, settings } = resolveNightShiftConfig(values, process.env);
  for (const [k, v] of settings) console.log(`# ${k}: ${v}`);

  if (values["dry-run"]) {
    const ingest = ingestRecords(readFindingsFile(findingsPath));
    console.log(`# dry run: ${ingest.total} record(s), ${ingest.findings.length} would be queued, ${ingest.rejected.length} rejected`);
    for (const r of ingest.rejected) console.log(`  rejected #${r.index}${r.key ? ` (${r.key})` : ""}: ${r.reason}`);
    for (const k of ingest.rewrittenKeys) console.log(`  key rewritten #${k.index}: ${JSON.stringify(k.from)} -> ${k.to}`);
    for (const f of ingest.findings) console.log(`  queue ${f.key}  ${f.type} ${f.severity}  ${f.rule}  ${f.file}:${f.line_range.start}-${f.line_range.end}`);
    for (const p of problems) console.log(`# would not run yet: ${p}`);
    return 0;
  }
  if (!options) {
    for (const p of problems) console.error(`error: ${p}`);
    console.error("nothing was run");
    return 2;
  }

  const report = await runNightShift(findingsPath, options);
  console.log(formatReport(report, process.env));
  const summaryPath = writeSummary(report, options.runsDir ?? "runs", process.env);
  console.log(`# summary written to ${summaryPath}`);
  return exitCodeFor(report);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`error: ${redact(msg, process.env)}`);
    process.exitCode = 2;
  },
);
