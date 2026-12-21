import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FindingRecord, ResultRecord } from "../src/contracts.ts";
import { parseResultRecord } from "../src/contracts.ts";
import type { FixResult, FixerConfig } from "../src/fixer.ts";
import { runFixer } from "../src/fixer.ts";
import type { FixedBranch, RemediationDeps, RemediationOptions, StepContext } from "../src/remediation.ts";
import {
  checkpointPath,
  readFindingState,
  readSavedCheckpoint,
  remediationWorkflow,
  resumeRemediation,
  resumeStep,
  runRemediation,
  statePath,
} from "../src/remediation.ts";
import { RUN_LOG_FIELDS } from "../src/runlog.ts";

const FAKE_TIRION = resolve("test/fixtures/fake-tirion.mjs");
const CHILD = resolve("test/fixtures/remediation-child.ts");
chmodSync(FAKE_TIRION, 0o755);

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix = "nw-remediation-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const finding: FindingRecord = {
  key: "AZx1-abc",
  rule: "javascript:S2076",
  type: "VULNERABILITY",
  severity: "CRITICAL",
  file: "src/run.js",
  line_range: { start: 1, end: 1 },
  message: "Change this code to not construct the OS command from user-controlled data.",
  cwe: ["78"],
};

function result(ctx: StepContext, over: Partial<ResultRecord>): ResultRecord {
  return {
    ts: ctx.now().toISOString(),
    run_id: ctx.runId,
    finding_id: finding.key,
    agent: "validator",
    step: ctx.step,
    outcome: "ok",
    next_status: "fixing",
    reason: "reachable from src/server.js",
    tokens_in: 0,
    tokens_out: 0,
    cost: 0,
    duration_ms: 0,
    ...over,
  };
}

interface Calls {
  validate: number;
  fix: number;
  regress: number;
  guard: number;
  discard: FixedBranch[];
  /** completedNodeIds of the saved checkpoint, read when each step's dep starts. */
  seen: Record<string, string[]>;
}

/** Stand-in deps: every step goes on unless `over` says otherwise. */
function standIns(stateDir: string, over: Partial<RemediationDeps> = {}): { deps: RemediationDeps; calls: Calls } {
  const calls: Calls = { validate: 0, fix: 0, regress: 0, guard: 0, discard: [], seen: {} };
  const peek = (name: string) => {
    calls.seen[name] = [...(readSavedCheckpoint(stateDir, finding.key)?.checkpoint.completedNodeIds ?? [])];
  };
  const base: RemediationDeps = {
    validate: (_f, ctx) => {
      calls.validate++;
      peek("validate");
      return result(ctx, { verdict: "confirmed" });
    },
    fix: (_f, ctx): FixResult => {
      calls.fix++;
      peek("fix");
      return {
        result: result(ctx, { agent: "fixer(tirion)", next_status: "testing", reason: "tirion patched src/run.js", tokens_in: 1200, tokens_out: 80, cost: 0.025 }),
        branch: "fix/AZx1-abc",
        worktree: null,
        commit: "0123456789abcdef",
        tirion: null,
      };
    },
    regress: () => {
      calls.regress++;
      peek("test");
      return { verdict: "PASS", reasons: [], summary: "PASS | BASE 3 passed, BRANCH 3 passed" };
    },
    guard: () => {
      calls.guard++;
      peek("guard");
      return { ok: true, violations: [] };
    },
    discard: (fixed) => {
      calls.discard.push(fixed);
    },
    now: () => new Date("2026-12-18T03:12:00Z"),
  };
  const wrap = <K extends keyof RemediationDeps>(k: K) => (over[k] ? over[k] : base[k]) as RemediationDeps[K];
  const deps: RemediationDeps = {
    validate: over.validate ? (f, c) => (calls.validate++, (over.validate as RemediationDeps["validate"])(f, c)) : base.validate,
    fix: over.fix ? (f, c) => (calls.fix++, (over.fix as RemediationDeps["fix"])(f, c)) : base.fix,
    regress: over.regress ? (f, x, c) => (calls.regress++, (over.regress as RemediationDeps["regress"])(f, x, c)) : base.regress,
    guard: over.guard ? (f, x, c) => (calls.guard++, (over.guard as RemediationDeps["guard"])(f, x, c)) : base.guard,
    discard: wrap("discard"),
    now: wrap("now"),
  };
  return { deps, calls };
}

function setup(over: Partial<RemediationDeps> = {}, opts: Partial<RemediationOptions> = {}) {
  const root = tmp();
  const stateDir = join(root, "state");
  const runsDir = join(root, "runs");
  const { deps, calls } = standIns(stateDir, over);
  const options: RemediationOptions = { stateDir, runsDir, runId: "run-1", deps, env: {}, ...opts };
  return { root, stateDir, runsDir, calls, options };
}

const jsonl = (path: string) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

test("the workflow is input -> validate -> fix -> test -> guard -> final", () => {
  const wf = remediationWorkflow();
  assert.equal(wf.id, "remediation");
  assert.deepEqual(
    wf.nodes.map((n) => n.id),
    ["input", "validate", "fix", "test", "guard", "final"],
  );
});

test("a clean run hands the Auditor {finding_id, status, branch, commit, regression, guard, results}", async () => {
  const { calls, options, runsDir, stateDir } = setup();
  const r = await runRemediation(finding, options);
  assert.equal(r.error, null);
  assert.equal(r.status, "auditing");
  assert.equal(r.finding_id, finding.key);
  assert.equal(r.branch, "fix/AZx1-abc");
  assert.equal(r.commit, "0123456789abcdef");
  assert.equal(r.regression?.verdict, "PASS");
  assert.deepEqual(r.guard, { ok: true, violations: [] });
  assert.deepEqual(
    r.results.map((x) => [x.agent, x.step, x.outcome, x.next_status]),
    [
      ["validator", "1 of 4", "ok", "fixing"],
      ["fixer(tirion)", "2 of 4", "ok", "testing"],
      ["sandbox", "3 of 4", "ok", "auditing"],
      ["system", "4 of 4", "ok", "auditing"],
    ],
  );
  for (const x of r.results) parseResultRecord(x);
  assert.deepEqual([calls.validate, calls.fix, calls.regress, calls.guard], [1, 1, 1, 1]);
  assert.equal(r.restarts, 0);
  assert.equal(readFindingState(stateDir, finding.key)?.status, "auditing");

  const log = jsonl(join(runsDir, "run-1.jsonl"));
  for (const e of log) assert.deepEqual(Object.keys(e), [...RUN_LOG_FIELDS]);
  const fixHandoff = log.find((e) => e.action === "handoff fix");
  assert.equal(fixHandoff?.tokens_in, 1200);
  assert.equal(fixHandoff?.cost, 0.025);
  assert.ok(log.some((e) => e.action === "start fix" && e.result === "status fixing" && e.step === "2 of 4"));
  assert.ok(log.some((e) => e.action === "start guard" && e.result === "status auditing" && e.step === "4 of 4"));
});

test("C1 a checkpoint is written through after every step, and no temp file is left", async () => {
  const { calls, options, runsDir, stateDir } = setup();
  await runRemediation(finding, options);
  // Each dep, when it starts, already finds the checkpoint of every step before it on disk.
  assert.deepEqual(calls.seen, {
    validate: ["input"],
    fix: ["input", "validate"],
    test: ["input", "validate", "fix"],
    guard: ["input", "validate", "fix", "test"],
  });
  const checkpoints = jsonl(join(runsDir, "run-1.jsonl")).filter((e) => e.action === "checkpoint");
  // One after each of the 6 supersteps (input, 4 steps, final) and the finished one.
  assert.equal(checkpoints.length, 7);
  assert.match(String(checkpoints[6].result), /^finished/);
  const saved = readSavedCheckpoint(stateDir, finding.key);
  assert.equal(saved?.checkpoint.phase, "finished");
  assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith(".tmp")), []);
  assert.ok(existsSync(checkpointPath(stateDir, finding.key)));
  assert.ok(existsSync(statePath(stateDir, finding.key)));
});

test("validator low_risk_skip -> skipped; later steps pass through without doing work", async () => {
  const { calls, options } = setup({
    validate: (_f, ctx) => result(ctx, { outcome: "skip", next_status: "skipped", verdict: "low_risk_skip", reason: "low_risk_skip(test-only code)" }),
  });
  const r = await runRemediation(finding, options);
  assert.equal(r.status, "skipped");
  assert.equal(r.error, null);
  assert.equal(r.branch, null);
  assert.deepEqual([calls.fix, calls.regress, calls.guard], [0, 0, 0]);
  assert.equal(r.results.length, 1);
  assert.equal(r.results[0].reason, "low_risk_skip(test-only code)");
});

test("validator needs_human stops the run at needs_human", async () => {
  const { calls, options, stateDir } = setup({
    validate: (_f, ctx) => result(ctx, { outcome: "needs_human", next_status: "needs_human", verdict: "needs_human", reason: "no entry points" }),
  });
  const r = await runRemediation(finding, options);
  assert.equal(r.status, "needs_human");
  assert.equal(readFindingState(stateDir, finding.key)?.last_error, "no entry points", "the Morning Report shows this reason");
  assert.equal(calls.fix, 0);
});

const failedFix = (_f: FindingRecord, ctx: StepContext): FixResult => ({
  result: result(ctx, { agent: "fixer(tirion)", outcome: "fail", next_status: "discarded", reason: "provider error: rate limited" }),
  branch: null,
  worktree: null,
  commit: null,
  tirion: null,
});

test("C7 a failed fix is discarded on the 1st attempt and needs a human on the 2nd", async () => {
  const first = setup({ fix: failedFix });
  const r1 = await runRemediation(finding, first.options);
  assert.equal(r1.status, "discarded");
  assert.equal(r1.attempts, 1);
  assert.equal(r1.results[1].reason, "provider error: rate limited");
  assert.deepEqual([first.calls.regress, first.calls.guard], [0, 0]);
  assert.equal(readFindingState(first.stateDir, finding.key)?.last_error, "provider error: rate limited");

  const second = setup({ fix: failedFix }, { attempts: 1 });
  const r2 = await runRemediation(finding, second.options);
  assert.equal(r2.status, "needs_human");
  assert.equal(r2.attempts, 2);
  assert.equal(r2.results[1].next_status, "needs_human");
});

test("a retry tells the Fixer why the last attempt failed, also under a new run id; a first attempt gets nothing", async () => {
  const seen: Array<string | undefined> = [];
  const { options } = setup({
    fix: (f, ctx) => {
      seen.push(ctx.previousFailure);
      return failedFix(f, ctx);
    },
  });
  await runRemediation(finding, options);
  await runRemediation(finding, { ...options, runId: "run-2" });
  assert.deepEqual(seen, [undefined, "provider error: rate limited"]);
});

test("regression FAIL discards the branch: status discarded with the reason", async () => {
  const { calls, options } = setup({
    regress: () => ({ verdict: "FAIL", reasons: ["'api::login' passed on BASE and failed on BRANCH"], summary: "FAIL" }),
  });
  const r = await runRemediation(finding, options);
  assert.equal(r.status, "discarded");
  assert.equal(r.branch, null);
  assert.equal(r.regression?.verdict, "FAIL");
  assert.equal(r.results[2].reason, "regression FAIL: 'api::login' passed on BASE and failed on BRANCH");
  assert.ok(r.results[2].evidence?.includes("branch fix/AZx1-abc discarded"));
  assert.deepEqual(calls.discard.map((d) => d.branch), ["fix/AZx1-abc"]);
  assert.equal(calls.guard, 0);
});

test("a guard-rail reject discards the branch: status discarded", async () => {
  const { calls, options } = setup({ guard: () => ({ ok: false, violations: ["adds a suppression (NOSONAR) in src/run.js: x // NOSONAR"] }) });
  const r = await runRemediation(finding, options);
  assert.equal(r.status, "discarded");
  assert.equal(r.guard?.ok, false);
  assert.match(r.results[3].reason, /^guard rails rejected the diff: adds a suppression \(NOSONAR\)/);
  assert.deepEqual(calls.discard.map((d) => d.branch), ["fix/AZx1-abc"]);
});

test("D11 a dependency that throws gives a failed result, never a throw", async () => {
  const boom = () => {
    throw new Error("docker daemon not running");
  };
  const t = setup({ regress: boom, discard: () => Promise.reject(new Error("worktree locked")) });
  const r = await runRemediation(finding, t.options);
  assert.equal(r.status, "discarded");
  assert.equal(r.error, "sandbox threw: docker daemon not running");
  assert.ok(r.results[2].evidence?.includes("cleanup failed: worktree locked"));

  const v = setup({ validate: boom });
  const rv = await runRemediation(finding, v.options);
  assert.equal(rv.status, "needs_human");
  assert.match(rv.error ?? "", /^validator threw/);

  const f = setup({ fix: () => Promise.reject(new Error("tirion missing")) });
  const rf = await runRemediation(finding, f.options);
  assert.equal(rf.status, "discarded");
  assert.equal(rf.error, "fixer threw: tirion missing");

  const g = setup({ guard: boom });
  const rg = await runRemediation(finding, g.options);
  assert.equal(rg.status, "discarded");
  assert.match(rg.error ?? "", /^guard rails threw/);

  // A bad finding, an unwritable state dir and a clock that throws all come back as results.
  const bad = await runRemediation({ ...finding, file: "../etc/passwd" }, setup().options);
  assert.match(bad.error ?? "", /^remediation error: file/);
  const root = tmp();
  writeFileSync(join(root, "not-a-dir"), "x");
  const unwritable = await runRemediation(finding, { ...setup().options, stateDir: join(root, "not-a-dir", "state") });
  assert.match(unwritable.error ?? "", /^remediation error/);
  const clock = await runRemediation(finding, setup({ now: boom }).options);
  assert.ok(clock.error);
});

test("resume with nothing saved starts fresh from options.finding, or reports why it cannot", async () => {
  const { calls, options } = setup();
  const none = await resumeRemediation(finding.key, options);
  assert.match(none.error ?? "", /nothing saved to resume/);
  const fresh = await resumeRemediation(finding.key, { ...options, finding });
  assert.equal(fresh.status, "auditing");
  assert.equal(fresh.restarts, 0);
  assert.equal(calls.validate, 1);
});

test("resumeStep names the first working step a checkpoint has not finished", () => {
  const cp = (done: string[]) => ({ id: "c", phase: "after_superstep" as const, superstep: 0, createdAt: "", completedNodeIds: done, scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} });
  assert.equal(resumeStep(cp(["input"])), 1);
  assert.equal(resumeStep(cp(["input", "validate"])), 2);
  assert.equal(resumeStep(cp(["input", "validate", "fix", "test", "guard", "final"])), 4);
});

// ---------------------------------------------------------------------------------------------
// Crash and resume (C1), recipe 39 style: a child process is killed with SIGKILL during the fix.

function targetRepo(): { repoDir: string; worktreeRoot: string } {
  const base = tmp("nw-remediation-repo-");
  const repoDir = join(base, "repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-C", repoDir, ...a], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "crew@example.invalid");
  git("config", "user.name", "crew");
  writeFileSync(join(repoDir, "src/run.js"), "exec('job ' + name);\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return { repoDir, worktreeRoot: join(base, "worktrees") };
}

interface CrashEnv {
  stateDir: string;
  runsDir: string;
  effects: string;
  repoDir: string;
  worktreeRoot: string;
  runId: string;
}

const effects = (path: string): string[] => (existsSync(path) ? jsonl(path).map((e) => String(e.op)) : []);

/** Runs the child until it has called the Fixer `fixCalls` times in all, then kills it with SIGKILL. */
async function crashDuringFix(env: CrashEnv, mode: "run" | "resume", fixCalls: number): Promise<NodeJS.Signals | null> {
  const child = spawn(process.execPath, [CHILD, JSON.stringify({ ...env, mode, finding })], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf8")));
  const exited = new Promise<NodeJS.Signals | null>((r) => child.once("exit", (_code, signal) => r(signal)));
  for (const started = Date.now(); effects(env.effects).filter((op) => op === "fix").length < fixCalls; ) {
    if (child.exitCode !== null || Date.now() - started > 30_000) {
      child.kill("SIGKILL");
      throw new Error(`the child never reached the fixer: ${stderr}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  child.kill("SIGKILL");
  return exited;
}

/** Resumes in this process with the REAL Fixer (fake Tirion) and REAL guard rails; validate is a counting stand-in. */
async function resumeHere(env: CrashEnv) {
  const fixer: FixerConfig = {
    repoDir: env.repoDir,
    worktreeRoot: env.worktreeRoot,
    baseRef: "main",
    tirionBin: FAKE_TIRION,
    tirionArgs: ["--fake=edit"],
    timeoutMs: 20_000,
  };
  const calls = { validate: 0, fix: 0 };
  const r = await resumeRemediation(finding.key, {
    stateDir: env.stateDir,
    runsDir: env.runsDir,
    fixer,
    env: {},
    deps: {
      validate: (_f, ctx) => {
        calls.validate++;
        return result(ctx, {});
      },
      fix: (f, ctx) => {
        calls.fix++;
        return runFixer(f, fixer, ctx);
      },
      // Docker is not needed for this test; the real compare is covered in regression.test.ts.
      regress: () => ({ verdict: "PASS", reasons: [], summary: "PASS | stand-in" }),
    },
  });
  return { r, calls };
}

function crashEnv(): CrashEnv {
  const root = tmp();
  return { ...targetRepo(), stateDir: join(root, "state"), runsDir: join(root, "runs"), effects: join(root, "effects.jsonl"), runId: "run-crash" };
}

function assertCleanBranch(env: CrashEnv, r: { branch: string | null; commit: string | null }) {
  assert.equal(r.branch, "fix/AZx1-abc");
  const subjects = execFileSync("git", ["-C", env.repoDir, "log", "--format=%s", "fix/AZx1-abc"], { encoding: "utf8" }).trim().split("\n");
  assert.ok(!subjects.includes("partial"), `partial commit from the killed run is gone: ${subjects.join(" | ")}`);
  assert.equal(subjects[1], "base");
  const files = execFileSync("git", ["-C", env.repoDir, "ls-tree", "-r", "--name-only", "fix/AZx1-abc"], { encoding: "utf8" }).trim();
  assert.equal(files, "src/run.js");
  assert.equal(execFileSync("git", ["-C", env.repoDir, "rev-parse", "fix/AZx1-abc"], { encoding: "utf8" }).trim(), r.commit);
}

test("C1 killed during the fix, the resume skips validate, re-runs the fix on a clean branch and finishes", async () => {
  const env = crashEnv();
  const signal = await crashDuringFix(env, "run", 1);
  assert.equal(signal, "SIGKILL");
  assert.deepEqual(effects(env.effects), ["validate", "fix"]);
  const saved = readSavedCheckpoint(env.stateDir, finding.key);
  assert.deepEqual(saved?.checkpoint.completedNodeIds, ["input", "validate"]);
  assert.deepEqual(saved?.checkpoint.nextNodeIds, ["fix"]);
  assert.equal(readFindingState(env.stateDir, finding.key)?.status, "fixing");

  const { r, calls } = await resumeHere(env);
  assert.equal(r.error, null, String(r.error));
  assert.equal(calls.validate, 0, "validate is not called again");
  assert.equal(calls.fix, 1, "the fix that was in flight runs again");
  assert.equal(r.status, "auditing");
  assert.equal(r.restarts, 1);
  assert.equal(readFindingState(env.stateDir, finding.key)?.restarts, 1);
  assert.deepEqual(
    r.results.map((x) => x.step),
    ["1 of 4", "2 of 4", "3 of 4", "4 of 4"],
  );
  assert.equal(r.results[0].reason, "reachable from src/server.js", "the validator's result is restored from the checkpoint");
  assertCleanBranch(env, r);

  const human = readFileSync(join(env.runsDir, "night-shift.log"), "utf8");
  assert.match(human, /^\d{2}:\d{2} system picked up again from step 2 of 4$/m);
  const log = jsonl(join(env.runsDir, "run-crash.jsonl"));
  assert.ok(log.some((e) => e.action === "resume" && e.step === "2 of 4"));
  assert.ok(log.findIndex((e) => e.action === "start fix") < log.findIndex((e) => e.action === "resume"), "the killed run's lines are still there");
});

test("C1 a second kill during the resumed fix, then a resume: restarts === 2", async () => {
  const env = crashEnv();
  assert.equal(await crashDuringFix(env, "run", 1), "SIGKILL");
  assert.equal(await crashDuringFix(env, "resume", 2), "SIGKILL");
  assert.deepEqual(effects(env.effects), ["validate", "fix", "fix"]);
  assert.equal(readFindingState(env.stateDir, finding.key)?.restarts, 1);

  const { r, calls } = await resumeHere(env);
  assert.equal(r.error, null, String(r.error));
  assert.equal(calls.validate, 0);
  assert.equal(calls.fix, 1);
  assert.equal(r.status, "auditing");
  assert.equal(r.restarts, 2);
  assertCleanBranch(env, r);
  const resumes = readFileSync(join(env.runsDir, "night-shift.log"), "utf8").match(/picked up again from step 2 of 4/g) ?? [];
  assert.equal(resumes.length, 2);
});
