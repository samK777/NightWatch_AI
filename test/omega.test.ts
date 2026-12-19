import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { auditRecordPath } from "../src/audit/auditor.ts";
import { loadAuditConfig } from "../src/audit/config.ts";
import type { FindingState } from "../src/contracts.ts";
import { MAX_ATTEMPTS, newFindingState } from "../src/contracts.ts";
import type { OmegaOptions } from "../src/omega.ts";
import { OMEGA_DISPOSITIONS, chooseRoute, runOmega } from "../src/omega.ts";
import { readFindingState, readSavedCheckpoint, resumeRemediation, runRemediation } from "../src/remediation.ts";
import type { Behaviour } from "./fixtures/omega-standins.ts";
import { commitFor, finding, standIns } from "./fixtures/omega-standins.ts";

const CHILD = resolve("test/fixtures/omega-child.ts");
const cfg = loadAuditConfig({ SONAR_TOKEN: "sqa_omega_token_1", SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p" });

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "nw-omega-"));
  dirs.push(d);
  return d;
}

function setup(b: Behaviour = {}, over: Partial<OmegaOptions> = {}) {
  const root = tmp();
  const stateDir = join(root, "state");
  const runsDir = join(root, "runs");
  const s = standIns(b);
  const opts: OmegaOptions = {
    stateDir,
    runsDir,
    runId: "night-1",
    env: {},
    remediation: { deps: s.remediation },
    audit: { repoDir: root, config: cfg, deps: s.audit },
    ...over,
  };
  return { root, stateDir, runsDir, s, opts };
}

const keys = (...ks: string[]) => ks.map(finding);
const by = (summary: Awaited<ReturnType<typeof runOmega>>, id: string) => {
  const o = summary.outcomes.find((x) => x.finding_id === id);
  assert.ok(o, `no outcome for ${id}`);
  return o;
};

test("chooseRoute: new -> run, in flight -> resume, discarded -> retry, terminal -> nothing", () => {
  const st = (status: FindingState["status"], attempts = 0): FindingState => ({ ...newFindingState("r", "F", new Date(0)), status, attempts });
  assert.equal(chooseRoute(null, false), "run");
  assert.equal(chooseRoute(null, true), "resume");
  for (const s of ["queued", "validating", "fixing", "testing", "auditing"] as const) assert.equal(chooseRoute(st(s), true), "resume", s);
  assert.equal(chooseRoute(st("discarded", 1), true), "retry");
  assert.equal(chooseRoute(st("discarded", MAX_ATTEMPTS), true), "terminal");
  for (const s of ["pr_opened", "needs_human", "skipped"] as const) assert.equal(chooseRoute(st(s), true), "terminal", s);
});

test("every valid finding is remediated, sent to the Auditor with its branch and commit, and kept in Hunter order", async () => {
  const { s, opts, stateDir } = setup();
  const sum = await runOmega(keys("A", "B"), opts);
  assert.deepEqual(sum.outcomes.map((o) => [o.finding_id, o.disposition, o.status]), [
    ["A", "ready_for_pr", "auditing"],
    ["B", "ready_for_pr", "auditing"],
  ]);
  assert.deepEqual(s.calls.reanalyzed, [
    { key: "A", branch: "fix/A", commit: commitFor(1) },
    { key: "B", branch: "fix/B", commit: commitFor(1) },
  ]);
  const a = by(sum, "A");
  assert.equal(a.audit?.decision.verdict, "pass");
  assert.deepEqual(a.remediation?.results.map((r) => r.agent), ["validator", "fixer(tirion)", "sandbox", "system"]);
  assert.equal(a.remediation?.regression?.verdict, "PASS");
  assert.equal(a.remediation?.guard?.ok, true);
  assert.equal(readFindingState(stateDir, "A")?.status, "auditing");
  assert.equal(sum.counts.ready_for_pr, 2);
  assert.equal(Object.keys(sum.counts).length, OMEGA_DISPOSITIONS.length);
});

test("skipped, needs_human, failing fixes and a throwing step never stop the findings after them", async () => {
  const { s, opts } = setup({
    validate: (k) => (k === "S" ? "low_risk_skip" : k === "H" ? "needs_human" : "confirmed"),
    fix: (k) => (k === "F" ? "fail" : k === "T" ? "throw" : "ok"),
  });
  const realRun = runRemediation;
  const sum = await runOmega(keys("S", "H", "F", "T", "X", "G"), {
    ...opts,
    deps: { run: (f, o) => (f.key === "X" ? Promise.reject(new Error("boom")) : realRun(f, o)) },
  });
  const d = Object.fromEntries(sum.outcomes.map((o) => [o.finding_id, o.disposition]));
  assert.deepEqual(d, { S: "skipped", H: "needs_human", F: "needs_human", T: "needs_human", X: "failed", G: "ready_for_pr" });
  // F and T failed their first attempt (discarded), went to the back of the queue, and were sent to a human on the second.
  assert.deepEqual(by(sum, "F").routes, ["run", "retry"]);
  assert.equal(s.calls.fix.F, MAX_ATTEMPTS);
  assert.equal(by(sum, "X").error, "coordinator error: boom");
  assert.equal(s.calls.reanalyze.G, 1);
  assert.equal(s.calls.reanalyze.F, undefined, "a finding that never produced a fix must not reach SonarQube");
});

test("invalid and duplicate findings are reported and the rest still run; invalid ones leave no saved state", async () => {
  const { s, opts, stateDir } = setup();
  const bad = { ...finding("bad"), key: "bad key/../x" };
  const noRange = { key: "R", rule: "x", type: "VULNERABILITY" };
  const sum = await runOmega([finding("A"), bad, 42, noRange, finding("A"), finding("B")], opts);
  assert.deepEqual(sum.outcomes.map((o) => o.disposition), ["ready_for_pr", "invalid", "invalid", "invalid", "duplicate", "ready_for_pr"]);
  assert.match(by(sum, "R").error ?? "", /line_range|finding/);
  assert.match(sum.outcomes[1]?.error ?? "", /^key: may contain only letters/);
  assert.equal(s.calls.fix.A, 1);
  assert.deepEqual(readdirSync(stateDir).filter((f) => !/^(A|B)\./.test(f)), []);
  await assert.rejects(() => runOmega("not a list", opts), TypeError);
});

test("an Auditor rejection discards the fix, the finding is retried once, and a second rejection goes to a human", async () => {
  const { s, opts, stateDir } = setup({ sonar: (k, n) => (k === "Q" || n === 1 ? "still_there" : "pass") });
  const sum = await runOmega(keys("R", "Q"), opts);
  const r = by(sum, "R");
  assert.equal(r.disposition, "ready_for_pr");
  assert.deepEqual(r.routes, ["run", "retry"]);
  assert.equal(readFindingState(stateDir, "R")?.attempts, 1);
  assert.equal(by(sum, "Q").disposition, "needs_human");
  assert.equal(readFindingState(stateDir, "Q")?.attempts, MAX_ATTEMPTS);
  assert.deepEqual(s.calls.discarded, ["fix/R", "fix/Q", "fix/Q"]);
});

test("a blocked audit (SonarQube unreachable) sends the finding to a human without using an attempt, others go on", async () => {
  const { opts, stateDir } = setup({ sonar: (k) => (k === "U" ? new Error("sonar down") : "pass") });
  const sum = await runOmega(keys("U", "V"), opts);
  assert.equal(by(sum, "U").disposition, "needs_human");
  assert.equal(readFindingState(stateDir, "U")?.attempts, 0);
  assert.equal(by(sum, "V").disposition, "ready_for_pr");
});

test("a second call never redoes finished work: terminal findings are untouched, an audited one is resumed and its decision reused", async () => {
  const { s, opts } = setup({ validate: (k) => (k === "S" ? "low_risk_skip" : k === "H" ? "needs_human" : "confirmed") });
  await runOmega(keys("S", "H", "A"), opts);
  const before = JSON.stringify([s.calls.validate, s.calls.fix, s.calls.reanalyze]);
  const sum = await runOmega(keys("S", "H", "A"), opts);
  assert.equal(JSON.stringify([s.calls.validate, s.calls.fix, s.calls.reanalyze]), before, "no validator, fixer or SonarQube call repeated");
  assert.deepEqual(by(sum, "S").routes, ["terminal"]);
  assert.deepEqual(by(sum, "H").routes, ["terminal"]);
  assert.equal(by(sum, "S").disposition, "skipped");
  assert.equal(by(sum, "H").disposition, "needs_human");
  const a = by(sum, "A");
  assert.deepEqual(a.routes, ["resume"]);
  assert.equal(a.audit?.resumed, true);
  assert.equal(a.disposition, "ready_for_pr");
});

test("findings are worked on in parallel only up to the concurrency limit", async () => {
  const one = setup({ fixDelayMs: 15 }, {});
  await runOmega(keys("A", "B", "C", "D"), one.opts);
  assert.equal(one.s.calls.peak, 1);
  const two = setup({ fixDelayMs: 15 }, { concurrency: 2 });
  const sum = await runOmega(keys("A", "B", "C", "D"), two.opts);
  assert.equal(two.s.calls.peak, 2);
  assert.equal(sum.counts.ready_for_pr, 4);
  await assert.rejects(() => runOmega([], { ...two.opts, concurrency: 0 }), RangeError);
});

test("the coordinator needs somewhere to audit: no repoDir is an options error, not a finding error", async () => {
  const { opts } = setup();
  await assert.rejects(() => runOmega([], { ...opts, audit: { config: cfg } }), /repoDir/);
});

test("the run log records queueing, routing and the Auditor handoff without secrets", async () => {
  const { opts, runsDir } = setup({}, { env: { SONAR_TOKEN: "sqa_omega_token_1" } });
  await runOmega(keys("A"), opts);
  const lines = readFileSync(join(runsDir, "night-1.jsonl"), "utf8").split("\n").filter(Boolean);
  const actions = lines.map((l) => (JSON.parse(l) as { action: string }).action);
  for (const want of ["queued", "route", "to auditor", "pass done", "done"]) assert.ok(actions.includes(want), `missing log action '${want}': ${actions.join(", ")}`);
  assert.ok(!lines.join("\n").includes("sqa_omega_token_1"));
});

test("crash recovery across the whole pipeline: SIGKILL mid-fix, then one more call finishes everything exactly once", { skip: process.platform === "win32" && "SIGKILL" }, async () => {
  const root = tmp();
  const args = { stateDir: join(root, "state"), runsDir: join(root, "runs"), repoDir: root, runId: "night-crash", killKey: "B", findings: ["A", "B", "C"] };
  const child = spawnSync(process.execPath, [CHILD, JSON.stringify(args)], { encoding: "utf8", timeout: 60_000 });
  assert.equal(child.signal, "SIGKILL", `child should have been killed mid-fix; stderr: ${child.stderr}`);

  // On disk after the kill: A fully audited, B validated but its fix unfinished, C never started.
  assert.equal(readFindingState(args.stateDir, "A")?.status, "auditing");
  assert.ok(existsSync(auditRecordPath(args.stateDir, "A")), "A's audit decision was saved");
  const b = readFindingState(args.stateDir, "B");
  assert.ok(b && !["auditing", "discarded", "pr_opened", "needs_human", "skipped"].includes(b.status), `B was in flight, not '${b?.status}'`);
  assert.ok(readSavedCheckpoint(args.stateDir, "B"), "B has a saved checkpoint");
  assert.equal(readFindingState(args.stateDir, "C"), null);

  // The restart: same findings, same stateDir, fresh process objects, no run id given.
  const s = standIns();
  const { runId: _unused, killKey: _k, findings: _f, ...rest } = args;
  const sum = await runOmega(keys("A", "B", "C"), {
    ...rest,
    env: {},
    remediation: { deps: s.remediation },
    audit: { repoDir: root, config: cfg, deps: s.audit },
  });
  assert.deepEqual(sum.outcomes.map((o) => [o.finding_id, o.disposition]), [["A", "ready_for_pr"], ["B", "ready_for_pr"], ["C", "ready_for_pr"]]);
  assert.deepEqual(sum.outcomes.map((o) => o.routes), [["resume"], ["resume"], ["run"]]);
  // A: nothing redone and the saved audit decision reused. B: validation was NOT repeated, the fix ran once.
  assert.equal(s.calls.validate.A, undefined);
  assert.equal(s.calls.fix.A, undefined);
  assert.equal(s.calls.reanalyze.A, undefined);
  assert.equal(by(sum, "A").audit?.resumed, true);
  assert.equal(s.calls.validate.B, undefined, "B's finished validate step is not redone");
  assert.equal(s.calls.fix.B, 1);
  assert.equal(by(sum, "B").remediation?.restarts, 1);
  assert.equal(readFindingState(args.stateDir, "B")?.run_id, "night-crash", "the resumed finding keeps the run id from its checkpoint");
  assert.equal(s.calls.fix.C, 1);
  assert.equal(readFindingState(args.stateDir, "C")?.status, "auditing");
  // Both entry points of Ujjwal's workflow were used; the contract is intact.
  assert.equal(typeof resumeRemediation, "function");
});
