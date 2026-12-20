import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runOmega } from "../../src/omega.ts";
import { standIns } from "../fixtures/omega-standins.ts";
import type { FindingRecord, FindingState, ResultRecord } from "../../src/contracts.ts";
import { RUN_LOG_FIELDS } from "../../src/runlog.ts";
import type { RemediationHandoff } from "../../src/remediation.ts";
import { readFindingState, statePath, writeJsonAtomic } from "../../src/remediation.ts";
import { loadAuditConfig } from "../../src/audit/config.ts";
import type { AuditDeps } from "../../src/audit/auditor.ts";
import { AUDIT_STEP, auditRecordPath, discardFixBranch, runAudit, worktreesFor } from "../../src/audit/auditor.ts";
import { SonarError } from "../../src/audit/sonar.ts";
import type { SonarEvidence, SonarIssue } from "../../src/audit/types.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix = "nw-audit-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const RUN = "night-1";
const COMMIT = "3f9c2a1b7d4e5f60718293a4b5c6d7e8f9012345";
const FINDING: FindingRecord = {
  key: "e2e-greet-s2076",
  rule: "javascript:S2076",
  type: "VULNERABILITY",
  severity: "BLOCKER",
  file: "src/routes/greet.js",
  line_range: { start: 9, end: 9 },
  message: "Change this code to not construct the OS command from user-controlled data.",
};
const cfg = loadAuditConfig({ SONAR_TOKEN: "sqa_audit_token_1", SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p" });

function result(over: Partial<ResultRecord> = {}): ResultRecord {
  return {
    ts: "2026-12-19T03:10:00.000Z",
    run_id: RUN,
    finding_id: FINDING.key,
    agent: "system",
    step: "4 of 4",
    outcome: "ok",
    next_status: "auditing",
    reason: "diff passes the guard rails; handed to the Auditor",
    tokens_in: 0,
    tokens_out: 0,
    cost: 0,
    duration_ms: 5,
    ...over,
  };
}

function handoff(over: Partial<RemediationHandoff> = {}): RemediationHandoff {
  return {
    finding_id: FINDING.key,
    status: "auditing",
    branch: "fix/e2e-greet-s2076",
    commit: COMMIT,
    regression: { verdict: "PASS", reasons: [], summary: "PASS: 15 passed on BASE, 15 on BRANCH" },
    guard: { ok: true, violations: [] },
    results: [result()],
    ...over,
  };
}

function evidence(over: Partial<SonarEvidence> = {}): SonarEvidence {
  return {
    branch: "fix/e2e-greet-s2076",
    commit: COMMIT,
    analysis_task_id: "T1",
    original_still_present: null,
    new_security_issues: [],
    quality_gate: "OK",
    failed_conditions: [],
    dashboard_url: "https://sonarcloud.io/dashboard?id=p&branch=fix%2Fe2e-greet-s2076",
    ...over,
  };
}

const stillThere: SonarIssue = { key: "B1", rule: FINDING.rule, type: "VULNERABILITY", file: FINDING.file, line: 9, severity: "BLOCKER", status: "OPEN", message: "m" };

interface Harness {
  stateDir: string;
  runsDir: string;
  sonarCalls: number;
  discarded: string[];
  deps: Partial<AuditDeps>;
}

/** Deps with a scripted Sonar: each call takes the next item (evidence or an error to throw). */
function harness(script: Array<SonarEvidence | Error>, attempts = 0): Harness {
  const h: Harness = { stateDir: tmp(), runsDir: tmp(), sonarCalls: 0, discarded: [], deps: {} };
  h.deps = {
    reanalyze: async () => {
      const next = script[Math.min(h.sonarCalls++, script.length - 1)]!;
      if (next instanceof Error) throw next;
      return next;
    },
    discard: (_repo, branch) => void h.discarded.push(branch),
    now: () => new Date("2026-12-19T03:20:00.000Z"),
  };
  // The state Remediation leaves behind after a successful guard step.
  const state: FindingState = {
    run_id: RUN,
    finding_id: FINDING.key,
    status: "auditing",
    branch: "fix/e2e-greet-s2076",
    pr_url: null,
    attempts,
    last_error: null,
    created_at: "2026-12-19T03:00:00.000Z",
    updated_at: "2026-12-19T03:10:00.000Z",
    restarts: 0,
  };
  writeJsonAtomic(statePath(h.stateDir, FINDING.key), state);
  return h;
}

const audit = (h: Harness, over: Partial<RemediationHandoff> = {}, attempts = 0) =>
  runAudit({ run_id: RUN, finding: FINDING, handoff: handoff(over), attempts }, { stateDir: h.stateDir, runsDir: h.runsDir, repoDir: "/repo", config: cfg, deps: h.deps, env: {} });

const logLines = (h: Harness): Array<Record<string, unknown>> =>
  readFileSync(join(h.runsDir, `${RUN}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

test("a fix SonarQube confirms passes, stays 'auditing' and is logged once", async () => {
  const h = harness([evidence()]);
  const out = await audit(h);
  assert.equal(out.decision.verdict, "pass");
  assert.deepEqual(out.decision.reasons, []);
  assert.equal(out.result.agent, "auditor(sonarqube)");
  assert.equal(out.result.step, AUDIT_STEP);
  assert.equal(out.result.outcome, "ok");
  assert.equal(out.result.next_status, "auditing");
  assert.ok(out.result.evidence?.some((e) => /quality gate OK/.test(e)));
  assert.ok(out.result.evidence?.some((e) => /15 passed on BASE/.test(e)));
  assert.equal(out.state.status, "auditing");
  assert.equal(out.state.attempts, 0);
  assert.deepEqual(h.discarded, []);
  assert.equal(readFindingState(h.stateDir, FINDING.key)?.status, "auditing");
  const lines = logLines(h);
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]!), [...RUN_LOG_FIELDS]);
  assert.equal(lines[0]!.agent, "auditor(sonarqube)");
  assert.equal(lines[0]!.action, "audit pass");
  assert.match(readFileSync(join(h.runsDir, "night-shift.log"), "utf8"), /auditor\(sonarqube\) audit pass e2e-greet-s2076 -> auditing/);
});

test("Sonar still reporting the issue rejects the fix: branch discarded, 'discarded', reason kept for the retry", async () => {
  const h = harness([evidence({ original_still_present: stillThere })]);
  const out = await audit(h);
  assert.equal(out.decision.verdict, "reject");
  assert.match(out.decision.reasons[0]!, /still reports javascript:S2076/);
  assert.equal(out.result.outcome, "fail");
  assert.equal(out.result.next_status, "discarded");
  assert.deepEqual(h.discarded, ["fix/e2e-greet-s2076"]);
  const s = readFindingState(h.stateDir, FINDING.key)!;
  assert.equal(s.status, "discarded");
  assert.equal(s.attempts, 1);
  assert.equal(s.branch, null);
  assert.match(s.last_error ?? "", /SonarQube rejects the fix: SonarQube still reports/);
});

test("the second failed attempt sends the finding to a human", async () => {
  const h = harness([evidence({ quality_gate: "ERROR", failed_conditions: [{ metric: "new_security_rating", status: "ERROR", actual: "5", threshold: "1" }] })], 1);
  const out = await audit(h, {}, 1);
  assert.equal(out.decision.verdict, "reject");
  assert.equal(out.state.status, "needs_human");
  assert.equal(out.state.attempts, 2);
  assert.equal(out.result.next_status, "needs_human");
  assert.match(out.decision.reasons[0]!, /quality gate ERROR: new_security_rating=5/);
});

test("a handoff that is not ready is rejected without calling SonarQube", async () => {
  const h = harness([evidence()]);
  const out = await audit(h, { regression: { verdict: "FAIL", reasons: ["'greets' passed on BASE and failed on BRANCH"], summary: "FAIL" } });
  assert.equal(h.sonarCalls, 0);
  assert.equal(out.decision.verdict, "reject");
  assert.match(out.result.reason, /not ready for audit: regression FAIL/);
  assert.deepEqual(h.discarded, ["fix/e2e-greet-s2076"]);
});

test("a handoff for another finding is rejected and no branch is touched", async () => {
  const h = harness([evidence()]);
  const out = await audit(h, { finding_id: "other", branch: "fix/other", results: [result({ finding_id: "other" })] });
  assert.equal(out.decision.verdict, "reject");
  assert.match(out.decision.reasons[0]!, /handoff is for 'other'/);
  assert.deepEqual(h.discarded, []);
  assert.equal(h.sonarCalls, 0);
});

test("missing Sonar configuration blocks: needs_human, branch kept, no attempt used", async () => {
  const h = harness([new SonarError("not_configured", "live SonarQube is not configured (missing SONAR_TOKEN)")]);
  const out = await audit(h);
  assert.equal(out.decision.verdict, "blocked");
  assert.equal(out.result.outcome, "needs_human");
  assert.equal(out.state.status, "needs_human");
  assert.equal(out.state.attempts, 0);
  assert.equal(out.state.branch, "fix/e2e-greet-s2076");
  assert.deepEqual(h.discarded, []);
  assert.match(out.result.reason, /kept for a human: SonarQube not_configured/);
});

test("scanner and analysis failures block instead of rejecting", async () => {
  for (const kind of ["scan_failed", "task_failed"] as const) {
    const h = harness([new SonarError(kind, "boom")]);
    const out = await audit(h);
    assert.equal(out.decision.verdict, "blocked", kind);
    assert.equal(h.sonarCalls, 1, `${kind} is not retried`);
  }
});

test("an API error or timeout is retried once, then blocks", async () => {
  const ok = harness([new SonarError("api", "HTTP 502"), evidence()]);
  assert.equal((await audit(ok)).decision.verdict, "pass");
  assert.equal(ok.sonarCalls, 2);
  const bad = harness([new SonarError("timeout", "still PENDING"), new SonarError("timeout", "still PENDING")]);
  assert.equal((await audit(bad)).decision.verdict, "blocked");
  assert.equal(bad.sonarCalls, 2);
  const plain = harness([new Error("socket hang up"), new Error("socket hang up")]);
  assert.equal((await audit(plain)).decision.verdict, "blocked", "unknown errors are treated as API errors");
});

test("a branch that moved after testing is rejected as an integrity problem", async () => {
  const h = harness([new SonarError("integrity", "fix/e2e-greet-s2076 moved to abc after commit 3f9c was tested")]);
  const out = await audit(h);
  assert.equal(out.decision.verdict, "reject");
  assert.equal(out.state.status, "discarded");
  assert.equal(h.sonarCalls, 1);
});

test("a rerun after the audit finished reuses the decision: no second scan, no double count", async () => {
  const h = harness([evidence({ original_still_present: stillThere })]);
  const first = await audit(h);
  const second = await audit(h);
  assert.equal(h.sonarCalls, 1);
  assert.equal(second.resumed, true);
  assert.deepEqual(second.decision, first.decision);
  assert.equal(second.state.attempts, 1);
  assert.equal(readFindingState(h.stateDir, FINDING.key)?.attempts, 1);
  assert.equal(logLines(h).length, 1, "no second log line");
});

test("a crash after the decision was saved repeats only the effects", async () => {
  const h = harness([evidence({ original_still_present: stillThere })]);
  await audit(h);
  // Simulate a kill after the decision was written but before its effects: mark it unapplied and roll back the state.
  const recPath = auditRecordPath(h.stateDir, FINDING.key);
  const rec = JSON.parse(readFileSync(recPath, "utf8")) as Record<string, unknown>;
  writeFileSync(recPath, JSON.stringify({ ...rec, applied: false }));
  writeJsonAtomic(statePath(h.stateDir, FINDING.key), { ...readFindingState(h.stateDir, FINDING.key)!, attempts: 1, status: "discarded" });
  const again = await audit(h);
  assert.equal(h.sonarCalls, 1, "SonarQube is not asked again");
  assert.equal(again.state.attempts, 1, "attempts come from the saved decision, not counted twice");
  assert.equal(again.state.status, "discarded");
  assert.equal(JSON.parse(readFileSync(recPath, "utf8")).applied, true);
});

test("a new commit for the same finding is audited afresh", async () => {
  const h = harness([evidence({ original_still_present: stillThere }), evidence({ commit: "aaaabbbbcccc" })]);
  await audit(h);
  const out = await audit(h, { commit: "aaaabbbbcccc" }, 1);
  assert.equal(h.sonarCalls, 2);
  assert.equal(out.resumed, false);
  assert.equal(out.decision.verdict, "pass");
  assert.equal(out.state.attempts, 1);
});

test("a discard failure is logged but does not stop the reject", async () => {
  const h = harness([evidence({ original_still_present: stillThere })]);
  h.deps.discard = () => {
    throw new Error("branch is checked out");
  };
  const out = await audit(h);
  assert.equal(out.state.status, "discarded");
  assert.match(String(logLines(h)[0]!.result), /could not discard fix\/e2e-greet-s2076: branch is checked out/);
});

test("worktreesFor skips the main worktree and matches the branch exactly", () => {
  const porcelain = [
    "worktree /repo\nHEAD 111\nbranch refs/heads/fix/F1",
    "worktree /wt/a\nHEAD 222\nbranch refs/heads/fix/F1",
    "worktree /wt/b\nHEAD 333\nbranch refs/heads/fix/F10",
    "worktree /wt/c\nHEAD 444\ndetached",
    "",
  ].join("\n\n");
  assert.deepEqual(worktreesFor(porcelain, "fix/F1"), ["/wt/a"]);
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function auditRepo() {
  const repo = tmp("nw-audit-repo-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "config", "user.name", "crew");
  git(repo, "config", "user.email", "crew@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  return repo;
}

test("direct audit cleanup preserves unowned branches and worktrees even at the expected path", () => {
  const repo = auditRepo();
  const worktreeRoot = tmp("nw-audit-wt-");
  const wt = join(worktreeRoot, "fix-F1");
  discardFixBranch(repo, "fix/F1"); // already gone: no error
  assert.throws(() => discardFixBranch(repo, "main"), /only fix\/<id> branches/);
  git(repo, "branch", "fix/F1");
  const audit = { worktreeRoot, runId: RUN, findingId: "F1", commit: git(repo, "rev-parse", "HEAD") };
  assert.throws(() => discardFixBranch(repo, "fix/F1"), /ownership context/);
  assert.throws(() => discardFixBranch(repo, "fix/F1", audit), /unowned/);
  git(repo, "worktree", "add", "-q", wt, "fix/F1");
  writeFileSync(join(wt, "mine"), "my work");
  assert.throws(() => discardFixBranch(repo, "fix/F1", audit), /unowned/);
  assert.equal(readFileSync(join(wt, "mine"), "utf8"), "my work");
  assert.equal(git(repo, "rev-parse", "fix/F1"), audit.commit);
});

for (const dirty of [false, true]) {
  test(`Omega audit rejection ${dirty ? "preserves dirty" : "removes clean"} owned fixer checkout`, async () => {
    const repoDir = auditRepo();
    const worktreeRoot = tmp("nw-audit-wt-");
    const wt = join(worktreeRoot, "fix-F1");
    const { validate, regress, guard } = standIns().remediation;
    let analyzed = false;
    const summary = await runOmega([{ ...FINDING, key: "F1", file: "a.txt" }], {
      stateDir: tmp(), runsDir: tmp(), runId: RUN, env: {}, shouldStop: () => analyzed,
      remediation: {
        fixer: { repoDir, worktreeRoot, baseRef: "main", timeoutMs: 20_000, tirionBin: process.execPath, tirionArgs: [resolve("test/fixtures/fake-tirion.mjs")] },
        deps: { validate, regress, guard },
      },
      audit: { config: cfg, deps: { reanalyze: async ({ branch, commit }) => {
        analyzed = true;
        if (dirty) writeFileSync(join(wt, "mine"), "my work");
        return evidence({ branch, commit, original_still_present: stillThere });
      } } },
    });
    const outcome = summary.outcomes[0];
    assert.equal(outcome.audit?.decision.verdict, "reject", outcome.error ?? "expected rejection");
    assert.equal(existsSync(wt), dirty);
    assert.equal(Boolean(git(repoDir, "branch", "--list", "fix/F1")), dirty);
    if (dirty) {
      assert.equal(readFileSync(join(wt, "mine"), "utf8"), "my work");
      assert.throws(() => discardFixBranch(repoDir, "fix/F1", { worktreeRoot, runId: RUN, findingId: "F1", commit: COMMIT }), /does not match/);
    }
    assert.equal(git(repoDir, "branch", "--show-current"), "main");
    assert.equal(readFileSync(join(repoDir, "a.txt"), "utf8"), "a");
  });
}
