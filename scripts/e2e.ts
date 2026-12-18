/**
 * End-to-end runner: runs the remediation workflow (src/remediation.ts) for ONE finding against a local
 * clone of the target repo, with the real default deps (static Validator, Tirion Fixer, Docker BASE vs
 * BRANCH regression, guard rails) unless a stand-in fixer is chosen. Writes runs/<run_id>.jsonl and
 * runs/night-shift.log and prints the returned RemediationResult as JSON.
 *
 * There is no SonarQube project yet, so the FindingRecords below are built by hand from the target's
 * README ("Known findings"); their keys start with "e2e-".
 *
 *   node scripts/e2e.ts --finding greet [--fixer tirion|standin-break-test|standin-edit-test]
 *        [--attempts N] [--run-id ID] [--resume] [--target .e2e/target] [--base-ref origin/main]
 *        [--image nightwatch-target-deps] [--timeout-ms 600000] [--sandbox-timeout-ms 300000]
 *        [--secret-env NAME ...]
 *
 * Stand-in fixers are NOT Tirion: they swap the Tirion binary for scripts/standin-fixer.mjs (the same
 * way test/fixer.test.ts does), so the real Fixer code still makes the clean branch and commits.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { FindingRecord } from "../src/contracts.ts";
import type { FixerConfig } from "../src/fixer.ts";
import type { RemediationOptions } from "../src/remediation.ts";
import { resumeRemediation, runRemediation } from "../src/remediation.ts";
import type { SandboxConfig } from "../src/sandbox.ts";

const S2076_MSG = "Change this code to not construct the OS command from user-controlled data.";

/** Hand-built from the target README's "Known findings" table; not from Sonar. */
export const FINDINGS: Record<string, FindingRecord> = {
  greet: {
    key: "e2e-greet-s2076",
    rule: "javascript:S2076",
    type: "VULNERABILITY",
    severity: "BLOCKER",
    file: "src/routes/greet.js",
    line_range: { start: 9, end: 9 },
    message: S2076_MSG,
    cwe: ["78"],
  },
  users: {
    key: "e2e-users-s3649",
    rule: "javascript:S3649",
    type: "VULNERABILITY",
    severity: "BLOCKER",
    file: "src/routes/users.js",
    line_range: { start: 9, end: 9 },
    message: "Change this code to not construct SQL queries directly from user-controlled data.",
    cwe: ["89"],
  },
  docs: {
    key: "e2e-docs-s2083",
    rule: "javascript:S2083",
    type: "VULNERABILITY",
    severity: "BLOCKER",
    file: "src/routes/docs.js",
    line_range: { start: 12, end: 12 },
    message: "Change this code to not construct the path from user-controlled data.",
    cwe: ["22"],
  },
  accounts: {
    key: "e2e-accounts-s4790",
    rule: "javascript:S4790",
    type: "SECURITY_HOTSPOT",
    severity: "MINOR",
    file: "src/routes/accounts.js",
    line_range: { start: 8, end: 8 },
    message: "Make sure this weak hash algorithm is not used in a sensitive context here.",
    cwe: ["328"],
  },
  redirect: {
    key: "e2e-redirect-s5146",
    rule: "javascript:S5146",
    type: "VULNERABILITY",
    severity: "CRITICAL",
    file: "src/routes/redirect.js",
    line_range: { start: 8, end: 8 },
    message: "Change this code to not perform redirects based on user-controlled data.",
    cwe: ["601"],
  },
  /** The two-file case: the command line is built here and run by src/lib/shell.js. */
  lines: {
    key: "e2e-lines-s2076",
    rule: "javascript:S2076",
    type: "VULNERABILITY",
    severity: "BLOCKER",
    file: "src/routes/lines.js",
    line_range: { start: 11, end: 11 },
    message: S2076_MSG,
    cwe: ["78"],
  },
};

const FIXERS = ["tirion", "standin-break-test", "standin-edit-test"] as const;
type FixerChoice = (typeof FIXERS)[number];

function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      finding: { type: "string" },
      fixer: { type: "string", default: "tirion" },
      attempts: { type: "string" },
      "run-id": { type: "string" },
      resume: { type: "boolean", default: false },
      target: { type: "string", default: ".e2e/target" },
      "base-ref": { type: "string", default: "origin/main" },
      worktrees: { type: "string", default: ".e2e/worktrees" },
      state: { type: "string", default: ".e2e/state" },
      runs: { type: "string", default: "runs" },
      image: { type: "string", default: "nightwatch-target-deps" },
      "timeout-ms": { type: "string", default: "600000" },
      "sandbox-timeout-ms": { type: "string", default: "300000" },
      "secret-env": { type: "string", multiple: true, default: [] },
    },
  });
  const finding = FINDINGS[values.finding ?? ""];
  if (!finding) throw new Error(`--finding must be one of: ${Object.keys(FINDINGS).join(", ")}`);
  const fixerChoice = values.fixer as FixerChoice;
  if (!FIXERS.includes(fixerChoice)) throw new Error(`--fixer must be one of: ${FIXERS.join(", ")}`);

  const fixer: FixerConfig = {
    repoDir: resolve(values.target),
    worktreeRoot: resolve(values.worktrees),
    baseRef: values["base-ref"],
    timeoutMs: Number(values["timeout-ms"]),
    secretEnv: values["secret-env"],
    // One Tirion run per attempt: no rerun after a lost provider connection.
    transientRetries: 0,
    ...(fixerChoice === "tirion"
      ? {}
      : { tirionBin: resolve("scripts/standin-fixer.mjs"), tirionArgs: [`--standin=${fixerChoice.slice("standin-".length)}`] }),
  };
  // The image holds the target's node_modules in /app (its Dockerfile); the sandbox copy lands in /work.
  const sandbox: SandboxConfig = {
    image: values.image,
    prepareCommand: "ln -s /app/node_modules node_modules",
    testCommand: "npm test",
    junitPath: "junit.xml",
    timeoutMs: Number(values["sandbox-timeout-ms"]),
    cpus: "2",
    memory: "2g",
  };
  const opts: RemediationOptions = {
    stateDir: resolve(values.state),
    runsDir: values.runs,
    fixer,
    sandbox,
    validator: { entryPoints: ["src/server.js"] },
    ...(values["run-id"] ? { runId: values["run-id"] } : {}),
    ...(values.attempts !== undefined ? { attempts: Number(values.attempts) } : {}),
  };
  const label = fixerChoice === "tirion" ? "tirion (real)" : `${fixerChoice} (STAND-IN fixer, not Tirion)`;
  console.log(`# finding ${finding.key} (${finding.rule} in ${finding.file}, hand-built, not from Sonar); fixer: ${label}`);
  const run = values.resume ? resumeRemediation(finding.key, { ...opts, finding }) : runRemediation(finding, opts);
  return run.then((result) => {
    console.log(JSON.stringify(result, null, 2));
  });
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 2;
});
