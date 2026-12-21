import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadAuditConfig } from "../src/audit/config.ts";
import { capFindings, exitCodeFor, formatReport, resolveNightShiftConfig, runNightShift, writeSummary } from "../src/nightshift.ts";
import type { OmegaSummary } from "../src/omega.ts";
import { standIns } from "./fixtures/omega-standins.ts";

const SECRET = "sqa_nightshift_secret_value_42";
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "nw-ns-"));
  dirs.push(d);
  return d;
};

/** A fake NightWatch cwd with a fake target clone and a fake scanner executable on PATH. */
function world() {
  const cwd = tmp();
  const target = tmp();
  mkdirSync(join(target, ".git"));
  const bin = tmp();
  const scanner = join(bin, "sonar-scanner-npm");
  writeFileSync(scanner, "#!/bin/sh\nexit 0\n");
  chmodSync(scanner, 0o755);
  const env: NodeJS.ProcessEnv = {
    PATH: bin,
    NIGHTWATCH_TARGET_REPO: target,
    NIGHTWATCH_SANDBOX_IMAGE: "target-deps",
    SONAR_TOKEN: SECRET,
    SONAR_ORGANIZATION: "org",
    SONAR_PROJECT_KEY: "org_proj",
  };
  return { cwd, target, bin, scanner, env };
}

const rawIssue = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  rule: "javascript:S2076",
  type: "VULNERABILITY",
  severity: "CRITICAL",
  component: "org_proj:src/run.js",
  line: 1,
  status: "OPEN",
  message: "m",
  ...over,
});

test("a complete setup resolves: env values, documented defaults, no problems", () => {
  const { cwd, target, env } = world();
  const r = resolveNightShiftConfig({}, env, cwd);
  assert.deepEqual(r.problems, []);
  const o = r.options;
  assert.ok(o);
  assert.equal(o.remediation?.fixer?.repoDir, target);
  assert.equal(o.remediation?.fixer?.baseRef, "origin/main");
  assert.equal(o.remediation?.fixer?.worktreeRoot, join(cwd, ".nightwatch/worktrees"));
  assert.equal(o.stateDir, join(cwd, ".nightwatch/state"));
  assert.equal(o.runsDir, join(cwd, "runs"));
  assert.equal(o.audit.repoDir, target);
  assert.equal(o.remediation?.sandbox?.image, "target-deps");
  assert.equal(o.remediation?.sandbox?.testCommand, "npm test");
  assert.equal(o.remediation?.sandbox?.timeoutMs, 300_000);
  assert.equal(o.remediation?.fixer?.timeoutMs, 600_000);
  assert.equal(o.concurrency, 1);
  assert.ok(!JSON.stringify(r.settings).includes(SECRET), "settings shown to the user hold no secret");
});

test("flags override the environment; lists come from flags or comma-separated variables", () => {
  const { cwd, env } = world();
  const r = resolveNightShiftConfig(
    { "base-ref": "origin/release", image: "other", concurrency: "3", "run-id": "night-7", "entry-point": ["src/server.js"], "secret-env": ["MODEL_KEY"] },
    { ...env, NIGHTWATCH_BASE_REF: "origin/dev", NIGHTWATCH_SECRET_ENV: "IGNORED" },
    cwd,
  );
  assert.deepEqual(r.problems, []);
  assert.equal(r.options?.remediation?.fixer?.baseRef, "origin/release");
  assert.equal(r.options?.remediation?.sandbox?.image, "other");
  assert.equal(r.options?.concurrency, 3);
  assert.equal(r.options?.runId, "night-7");
  assert.deepEqual(r.options?.remediation?.validator?.entryPoints, ["src/server.js"]);
  assert.deepEqual(r.options?.remediation?.fixer?.secretEnv, ["MODEL_KEY"]);
  const fromEnv = resolveNightShiftConfig({}, { ...env, NIGHTWATCH_ENTRY_POINTS: "a.js, b.js", NIGHTWATCH_SECRET_ENV: "K1,K2" }, cwd);
  assert.deepEqual(fromEnv.options?.remediation?.validator?.entryPoints, ["a.js", "b.js"]);
  assert.deepEqual(fromEnv.options?.remediation?.fixer?.secretEnv, ["K1", "K2"]);
});

test("every unsafe or incomplete setting is reported together and no options are produced", () => {
  const { cwd, target, bin } = world();
  const notGit = tmp();
  const cases: [string, NodeJS.ProcessEnv, RegExp][] = [
    ["no target", { PATH: bin }, /NIGHTWATCH_TARGET_REPO/],
    ["target not a git clone", { NIGHTWATCH_TARGET_REPO: notGit }, /not a git clone/],
    ["target missing", { NIGHTWATCH_TARGET_REPO: join(cwd, "nope") }, /not a directory/],
    ["target is cwd", { NIGHTWATCH_TARGET_REPO: cwd }, /current directory/],
    ["worktrees inside target", { NIGHTWATCH_TARGET_REPO: target, NIGHTWATCH_WORKTREE_ROOT: join(target, "wt") }, /inside the target/],
    ["state outside allowed folders", { NIGHTWATCH_STATE_DIR: "/etc/nightwatch-state" }, /state dir: .*outside the allowed/],
    ["no image", { NIGHTWATCH_SANDBOX_IMAGE: "" }, /sandbox image/],
    ["bad number", { NIGHTWATCH_TIRION_TIMEOUT_MS: "abc" }, /positive integer/],
    ["no sonar token", { SONAR_TOKEN: "" }, /SonarCloud settings missing: SONAR_TOKEN/],
    ["scanner missing", { PATH: "/nonexistent" }, /scanner "sonar-scanner-npm" not found/],
  ];
  for (const [name, over, re] of cases) {
    const { env } = world();
    const r = resolveNightShiftConfig({}, { ...env, ...over, ...(name === "no target" ? { NIGHTWATCH_TARGET_REPO: "" } : {}) }, cwd);
    assert.equal(r.options, null, name);
    assert.ok(r.problems.some((p) => re.test(p)), `${name}: ${r.problems.join(" | ")}`);
  }
});

test("a GitHub token without a repository warns that no pull requests will be opened", () => {
  const { cwd, env } = world();
  const warnings = (over: NodeJS.ProcessEnv) => resolveNightShiftConfig({}, { ...env, ...over }, cwd).warnings;
  const token = { GITHUB_TOKEN: "not-a-real-token" };
  assert.deepEqual(warnings({}), []);
  assert.deepEqual(warnings({ ...token, GITHUB_REPO: "o/r" }), []);
  assert.match(warnings(token).join("\n"), /GITHUB_REPO is not: no pull requests will be opened/);
  assert.doesNotMatch(warnings(token).join("\n"), /not-a-real-token/);
});

test("capFindings keeps the first N in queue order, or everything without a limit", () => {
  assert.deepEqual(capFindings(["a", "b", "c"], 1), ["a"]);
  assert.deepEqual(capFindings(["a", "b"], 5), ["a", "b"]);
  assert.deepEqual(capFindings(["a", "b"], undefined), ["a", "b"]);
});

test("--allow-blocked-audit starts without Sonar settings or scanner, as a printed warning instead of a problem", () => {
  const { cwd, env } = world();
  const bare = { ...env, SONAR_TOKEN: "", SONAR_ORGANIZATION: "", PATH: "/nonexistent" };
  const refused = resolveNightShiftConfig({}, bare, cwd);
  assert.equal(refused.options, null);
  assert.deepEqual(refused.warnings, []);
  const allowed = resolveNightShiftConfig({ "allow-blocked-audit": true }, bare, cwd);
  assert.deepEqual(allowed.problems, []);
  assert.ok(allowed.options);
  assert.equal(allowed.options.audit.config.sonar.token, null);
  assert.equal(allowed.warnings.length, 2);
  assert.ok(allowed.warnings.every((w) => /--allow-blocked-audit: every audit will be blocked/.test(w)), allowed.warnings.join(" | "));
  assert.ok(allowed.warnings.some((w) => /SONAR_TOKEN, SONAR_ORGANIZATION/.test(w)));
  // The flag only waives Sonar: any other problem still refuses the run.
  const other = resolveNightShiftConfig({ "allow-blocked-audit": true }, { ...bare, NIGHTWATCH_SANDBOX_IMAGE: "" }, cwd);
  assert.equal(other.options, null);
  assert.ok(other.problems.some((p) => /sandbox image/.test(p)));
  // With complete settings the flag changes nothing.
  const full = resolveNightShiftConfig({ "allow-blocked-audit": true }, env, cwd);
  assert.deepEqual(full.warnings, []);
  assert.ok(full.options);
});

test("a scanner installed in the project's node_modules is picked by absolute path when SONAR_SCANNER is unset", () => {
  const { cwd, env } = world();
  const local = join(cwd, "node_modules", ".bin");
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, "sonar-scanner-npm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(local, "sonar-scanner-npm"), 0o755);
  const r = resolveNightShiftConfig({}, { ...env, PATH: "/nonexistent" }, cwd);
  assert.deepEqual(r.problems, []);
  assert.equal(r.options?.audit.config.sonar.scanner, join(local, "sonar-scanner-npm"));
});

test("end to end: a Sonar-shaped file goes through ingestion into the real runOmega; rejects never reach it", async () => {
  const { cwd, target, env } = world();
  const resolved = resolveNightShiftConfig({}, env, cwd);
  assert.ok(resolved.options);
  const s = standIns();
  const file = join(cwd, "findings.json");
  writeFileSync(
    file,
    JSON.stringify([
      rawIssue("AZ-1"),
      rawIssue("closed-1", { status: "CLOSED" }),
      rawIssue("smell-1", { type: "CODE_SMELL" }),
      { key: "HS 1", ruleKey: "javascript:S5122", component: "org_proj:src/x.js", line: 3, status: "TO_REVIEW", message: "m", vulnerabilityProbability: "HIGH", securityCategory: "cors" },
      rawIssue("AZ-1"),
    ]),
  );
  const options = { ...resolved.options, stateDir: join(cwd, "st"), runsDir: join(cwd, "ru"), remediation: { deps: s.remediation }, audit: { repoDir: target, config: loadAuditConfig(env), deps: s.audit } };
  const report = await runNightShift(file, options);
  assert.equal(report.ingest.total, 5);
  assert.equal(report.ingest.accepted, 3);
  assert.deepEqual(report.ingest.rejected.map((r) => r.key), ["closed-1", "smell-1"]);
  assert.equal(report.ingest.rewrittenKeys.length, 1);
  assert.deepEqual(report.omega.outcomes.map((o) => o.disposition), ["ready_for_pr", "ready_for_pr", "duplicate"]);
  assert.equal(s.calls.fix["AZ-1"], 1);
  assert.equal(exitCodeFor(report), 0);

  const text = formatReport(report, env);
  assert.match(text, /5 record\(s\), 3 accepted, 2 rejected, 1 key\(s\) rewritten/);
  assert.match(text, /rejected #1 \(closed-1\): status CLOSED is not open/);
  assert.match(text, /ready_for_pr 2/);
  const path = writeSummary(report, options.runsDir, env);
  const body = JSON.parse(readFileSync(path, "utf8")) as { counts: Record<string, number>; outcomes: { finding_id: string }[] };
  assert.equal(body.counts.ready_for_pr, 2);
  assert.ok((body.outcomes[0] as { reason?: string }).reason, "the summary says why each finding stopped or passed");
  assert.deepEqual(readdirSync(options.runsDir).filter((f) => f.endsWith(".tmp")), []);
  assert.ok(!readFileSync(path, "utf8").includes(SECRET));
});

test("reports redact secrets from error text, and any failed finding makes the exit code 1", () => {
  const omega: OmegaSummary = {
    run_id: "run-x",
    counts: { ready_for_pr: 0, pr_opened: 0, needs_human: 0, skipped: 0, discarded: 0, failed: 1, invalid: 0, duplicate: 0 },
    outcomes: [{ finding_id: "F", disposition: "failed", status: "fixing", routes: ["run"], remediation: null, audit: null, pr: null, error: `coordinator error: token ${SECRET} rejected\nline2` }],
    report: null,
    report_error: null,
  };
  const report = { run_id: "run-x", started_at: "a", finished_at: "b", findings_file: "f.json", ingest: { total: 1, accepted: 1, rejected: [], rewrittenKeys: [], notes: [] }, omega };
  const env = { SONAR_TOKEN: SECRET };
  const text = formatReport(report, env);
  assert.ok(!text.includes(SECRET));
  assert.match(text, /\[REDACTED\]/);
  assert.equal(exitCodeFor(report), 1);
  const d = tmp();
  assert.ok(!readFileSync(writeSummary(report, d, env), "utf8").includes(SECRET));
});

test("CLI refuses a live queue from a different project before preflight or polling", () => {
  const d = tmp();
  writeFileSync(join(d, ".env"), "SONAR_PROJECT_KEY=original\n");
  const r = spawnSync(process.execPath, [resolve("scripts/night-shift.ts"), "--from-sonar", "other", "--allow-blocked-audit"], {
    cwd: d, encoding: "utf8", env: { PATH: process.env.PATH ?? "" },
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--from-sonar must match SONAR_PROJECT_KEY/);
  assert.deepEqual(readdirSync(d), [".env"]);
});

test("CLI: --dry-run converts and lists findings without running or writing anything", () => {
  const d = tmp();
  const file = join(d, "f.json");
  writeFileSync(file, JSON.stringify([rawIssue("AZ-1"), rawIssue("bad", { type: "BUG" })]));
  const r = spawnSync(process.execPath, [resolve("scripts/night-shift.ts"), "--findings", file, "--dry-run", "--dotenv", join(d, "none.env")], { cwd: d, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dry run: 2 record\(s\), 1 would be queued, 1 rejected/);
  assert.match(r.stdout, /queue AZ-1 {2}VULNERABILITY CRITICAL {2}javascript:S2076 {2}src\/run.js:1-1/);
  assert.match(r.stdout, /would not run yet: target repository/);
  assert.deepEqual(readdirSync(d).sort(), ["f.json"], "dry run left no files behind");
});

test("CLI: a real run with missing settings exits 2 before doing anything; usage errors exit 2", () => {
  const d = tmp();
  const file = join(d, "f.json");
  writeFileSync(file, JSON.stringify([rawIssue("AZ-1")]));
  const clean = { PATH: process.env.PATH ?? "", SONAR_TOKEN: SECRET };
  const run = (args: string[]) => spawnSync(process.execPath, [resolve("scripts/night-shift.ts"), ...args], { cwd: d, encoding: "utf8", env: clean });
  const r = run(["--findings", file, "--dotenv", join(d, "none.env")]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /error: target repository: set NIGHTWATCH_TARGET_REPO/);
  assert.match(r.stderr, /nothing was run/);
  assert.ok(!(r.stdout + r.stderr).includes(SECRET));
  assert.ok(!existsSync(join(d, ".nightwatch")) && !existsSync(join(d, "runs")), "no state or run folders created");
  assert.equal(run([]).status, 2);
  assert.equal(run(["--findings", join(d, "missing.json"), "--dry-run"]).status, 2);
});
