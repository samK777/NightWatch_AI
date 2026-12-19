/**
 * The whole night shift behind one command: findings -> Omega coordinator (src/omega.ts) -> Validation &
 * Remediation -> Auditor (SonarQube re-analysis) -> PR step (draft PR or local proposal, never a merge) ->
 * Morning Report, rewritten after every finding and once at the end.
 *
 *   npm run night-shift -- --findings findings.json [--run-id ID] [--target .e2e/target]
 *        [--base-ref origin/main] [--worktrees .e2e/worktrees] [--state .e2e/state] [--runs runs]
 *        [--out reports] [--fixer tirion|standin-break-test|standin-edit-test] [--concurrency 1]
 *        [--image nightwatch-target-deps] [--test-command "npm test"] [--prepare-command CMD]
 *        [--junit junit.xml] [--entry src/server.js ...] [--timeout-ms 600000]
 *        [--sandbox-timeout-ms 300000] [--secret-env NAME ...]
 *
 * --findings is a JSON file holding FindingRecords (src/contracts.ts): an array, or { "findings": [...] }.
 * Settings (SonarQube, GitHub, NIGHTWATCH_REPORTS_DIR, NIGHTWATCH_PROPOSALS_DIR) come from the environment and
 * .env through the existing loaders (src/audit/config.ts). --out defaults to NIGHTWATCH_REPORTS_DIR.
 * Rerun the same command after a crash: every finding resumes from its saved state in --state.
 *
 * TODO(Hunter): the Sonar Hunter does not exist yet, so findings come only from --findings. When the Hunter
 * lands, add a --from-sonar source that turns its issue export into FindingRecords and feeds runOmega the same way.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { describeConfig, loadAuditConfig, loadDotEnv } from "../src/audit/config.ts";
import type { FixerConfig } from "../src/fixer.ts";
import { runOmega } from "../src/omega.ts";
import { resolveAllowedDir } from "../src/paths.ts";
import type { SandboxConfig } from "../src/sandbox.ts";

const FIXERS = ["tirion", "standin-break-test", "standin-edit-test"] as const;
type FixerChoice = (typeof FIXERS)[number];

const USAGE = "usage: npm run night-shift -- --findings <file.json> [--run-id ID] [--target DIR] [--state DIR] [--runs DIR] [--out DIR] (see scripts/night-shift.ts)";

class UsageError extends Error {}

/** FindingRecords from the file: a JSON array or an object with a "findings" array. Each is checked by runOmega. */
function readFindings(file: string): unknown[] {
  const data = JSON.parse(readFileSync(resolveAllowedDir(file), "utf8")) as unknown;
  if (Array.isArray(data)) return data;
  const list = (data as { findings?: unknown } | null)?.findings;
  if (Array.isArray(list)) return list;
  throw new UsageError(`${file} must hold a JSON array of FindingRecords or { "findings": [...] }`);
}

function positiveInt(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${name} must be a positive integer`);
  return n;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      findings: { type: "string" },
      "run-id": { type: "string" },
      target: { type: "string", default: ".e2e/target" },
      "base-ref": { type: "string", default: "origin/main" },
      worktrees: { type: "string", default: ".e2e/worktrees" },
      state: { type: "string", default: ".e2e/state" },
      runs: { type: "string", default: "runs" },
      out: { type: "string" },
      fixer: { type: "string", default: "tirion" },
      concurrency: { type: "string", default: "1" },
      image: { type: "string", default: "nightwatch-target-deps" },
      "test-command": { type: "string", default: "npm test" },
      "prepare-command": { type: "string", default: "ln -s /app/node_modules node_modules" },
      junit: { type: "string", default: "junit.xml" },
      entry: { type: "string", multiple: true, default: ["src/server.js"] },
      "timeout-ms": { type: "string", default: "600000" },
      "sandbox-timeout-ms": { type: "string", default: "300000" },
      "secret-env": { type: "string", multiple: true, default: [] },
    },
  });
  if (!values.findings) throw new UsageError("--findings is required (the Sonar Hunter does not exist yet)");
  const fixerChoice = values.fixer as FixerChoice;
  if (!FIXERS.includes(fixerChoice)) throw new UsageError(`--fixer must be one of: ${FIXERS.join(", ")}`);

  loadDotEnv();
  const cfg = loadAuditConfig();
  const findings = readFindings(values.findings);
  const runId = values["run-id"] ?? `night-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const repoDir = resolveAllowedDir(values.target);

  const fixer: FixerConfig = {
    repoDir,
    worktreeRoot: resolveAllowedDir(values.worktrees),
    baseRef: values["base-ref"],
    timeoutMs: positiveInt("timeout-ms", values["timeout-ms"]),
    secretEnv: values["secret-env"],
    transientRetries: 0,
    ...(fixerChoice === "tirion"
      ? {}
      : { tirionBin: resolveAllowedDir("scripts/standin-fixer.mjs"), tirionArgs: [`--standin=${fixerChoice.slice("standin-".length)}`] }),
  };
  const sandbox: SandboxConfig = {
    image: values.image,
    prepareCommand: values["prepare-command"],
    testCommand: values["test-command"],
    junitPath: values.junit,
    timeoutMs: positiveInt("sandbox-timeout-ms", values["sandbox-timeout-ms"]),
    cpus: "2",
    memory: "2g",
  };

  console.log(`# night shift ${runId}: ${findings.length} finding(s) from ${values.findings}; fixer ${fixerChoice}${fixerChoice === "tirion" ? "" : " (STAND-IN, not Tirion)"}`);
  console.log(`# ${describeConfig(cfg)}`);
  const summary = await runOmega(findings, {
    stateDir: resolveAllowedDir(values.state),
    runsDir: values.runs,
    runId,
    concurrency: positiveInt("concurrency", values.concurrency),
    remediation: { fixer, sandbox, validator: { entryPoints: values.entry } },
    audit: { repoDir, config: cfg },
    pr: { config: cfg },
    report: { reportsDir: values.out ?? cfg.reportsDir, runId },
  });

  for (const o of summary.outcomes) {
    console.log(`${o.finding_id}: ${o.disposition}${o.status ? ` (${o.status})` : ""}${o.pr?.proposal.url ? ` ${o.pr.proposal.url}` : ""}${o.error ? ` - ${o.error}` : ""}`);
  }
  if (summary.report) {
    console.log(summary.report.headline);
    console.log(`Morning Report: ${summary.report.markdown_path}`);
  } else {
    console.error(`Morning Report not written: ${summary.report_error ?? "unknown error"}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  if (err instanceof UsageError) console.error(USAGE);
  process.exitCode = 2;
});
