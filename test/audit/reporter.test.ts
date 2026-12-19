import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FindingState, FindingStatus } from "../../src/contracts.ts";
import { RunLog } from "../../src/runlog.ts";
import { ReportPathError, buildReport, confineToRoot, renderMarkdown, writeReport } from "../../src/audit/reporter.ts";

/** The temp folders these tests use live under the OS temp folder, so that is the allowed root. */
const ROOT = tmpdir();
import type { AuditDecision } from "../../src/audit/types.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "nw-report-"));
  dirs.push(d);
  return d;
}

const RUN = "night-1";

function state(id: string, status: FindingStatus, over: Partial<FindingState> = {}): FindingState {
  return {
    run_id: RUN, finding_id: id, status, branch: null, pr_url: null, attempts: 0, last_error: null,
    created_at: "2026-12-19T01:00:00.000Z", updated_at: "2026-12-19T04:00:00.000Z", restarts: 0, ...over,
  };
}

function decision(id: string, verdict: AuditDecision["verdict"], over: Partial<AuditDecision> = {}): AuditDecision {
  return {
    finding_id: id, verdict, reasons: [], branch: `fix/${id}`, commit: "abc1234", regression_summary: "PASS",
    sonar: {
      branch: `fix/${id}`, commit: "abc1234", analysis_task_id: "T", original_still_present: null, new_security_issues: [],
      quality_gate: "OK", failed_conditions: [], dashboard_url: `https://sonarcloud.io/dashboard?id=p&branch=fix%2F${id}`,
    },
    ...over,
  };
}

function setup(): { stateDir: string; runsDir: string } {
  const stateDir = tmp();
  const runsDir = tmp();
  const w = (name: string, v: unknown) => writeFileSync(join(stateDir, name), JSON.stringify(v));
  // Fixed: PR opened.
  w("greet.state.json", state("greet", "pr_opened", { branch: "fix/greet", pr_url: "https://github.com/o/r/pull/12", restarts: 1 }));
  w("greet.audit.json", { run_id: RUN, decision: decision("greet", "pass") });
  w("greet.pr.json", {
    run_id: RUN, applied: true, proposal_path: null,
    finding: { key: "greet", rule: "javascript:S2076", file: "src/routes/greet.js", severity: "BLOCKER" },
    proposal: { title: "[NightWatch] Fix", url: "https://github.com/o/r/pull/12" },
  });
  // Rejected twice: needs a human.
  w("users.state.json", state("users", "needs_human", { attempts: 2, last_error: "SonarQube rejects the fix: quality gate ERROR" }));
  w("users.audit.json", { run_id: RUN, decision: decision("users", "reject", { reasons: ["quality gate ERROR: new_security_rating=5 (limit 1)"] }) });
  // Skipped by the Validator.
  w("docs.state.json", state("docs", "skipped", { last_error: "flagged file is test code" }));
  // Interrupted: still fixing, and one discarded with an attempt left.
  w("lines.state.json", state("lines", "fixing"));
  w("redirect.state.json", state("redirect", "discarded", { attempts: 1, last_error: "regression FAIL" }));
  // Another run's finding and a broken file are ignored.
  w("old.state.json", { ...state("old", "pr_opened"), run_id: "night-0" });
  w("broken.state.json", "{not json");

  const log = new RunLog({ dir: runsDir, runId: RUN, now: () => new Date("2026-12-19T01:00:00.000Z"), env: {} });
  log.write({ agent: "fixer(tirion)", finding_id: "greet", step: "2 of 4", action: "fix", result: "ok", tokens_in: 1000, tokens_out: 200, cost: 0.02, duration_ms: 60_000 });
  const late = new RunLog({ dir: runsDir, runId: RUN, now: () => new Date("2026-12-19T04:30:00.000Z"), env: {} });
  late.write({ agent: "system", finding_id: "greet", step: "3 of 4", action: "resume", result: "picked up again" });
  late.write({ agent: "fixer(tirion)", finding_id: "users", step: "2 of 4", action: "fix", result: "ok", tokens_in: 500, tokens_out: 100, cost: 0.01, duration_ms: 30_000 });
  appendFileSync(join(runsDir, `${RUN}.jsonl`), '{"ts":"2026-12-19T04:31');
  return { stateDir, runsDir };
}

test("the report counts each finding by its recorded status and ignores other runs", () => {
  const { stateDir, runsDir } = setup();
  const r = buildReport({ stateDir, runsDir, runId: RUN, root: ROOT, now: () => new Date("2026-12-19T06:00:00.000Z") });
  assert.equal(r.counts.total, 5);
  assert.equal(r.counts.pr_opened, 1);
  assert.equal(r.counts.needs_human, 1);
  assert.equal(r.counts.skipped, 1);
  assert.equal(r.counts.unfinished, 2, "fixing and discarded are not finished");
  assert.deepEqual(r.findings.map((f) => f.finding_id).sort(), ["docs", "greet", "lines", "redirect", "users"]);
  const greet = r.findings.find((f) => f.finding_id === "greet")!;
  assert.equal(greet.pr_url, "https://github.com/o/r/pull/12");
  assert.equal(greet.rule, "javascript:S2076");
  assert.equal(greet.audit?.verdict, "pass");
});

test("run health totals come from the run log; a torn last line is counted, not fatal", () => {
  const { stateDir, runsDir } = setup();
  const r = buildReport({ stateDir, runsDir, runId: RUN, root: ROOT });
  assert.equal(r.resumes, 1);
  assert.equal(r.unreadable_log_lines, 1);
  assert.deepEqual(r.agents["fixer(tirion)"], { actions: 2, tokens_in: 1500, tokens_out: 300, cost: 0.03, duration_ms: 90_000 });
  assert.equal(r.started_at, "2026-12-19T01:00:00.000Z");
  assert.equal(r.ended_at, "2026-12-19T04:30:00.000Z");
});

test("the markdown lists PRs, rejections, humans, skips and unfinished work in their own sections", () => {
  const { stateDir, runsDir } = setup();
  const md = renderMarkdown(buildReport({ stateDir, runsDir, runId: RUN, root: ROOT }), {});
  assert.match(md, /\| 5 \| 1 \| 1 \| 1 \| 2 \|/);
  assert.match(md, /\*\*2 finding\(s\) did not finish and are not fixed\.\*\*/);
  assert.match(md, /\| greet \| BLOCKER \| javascript:S2076 \| src\/routes\/greet.js \| https:\/\/github.com\/o\/r\/pull\/12 \| original issue gone; 0 new security issue\(s\); gate OK \|/);
  assert.match(md, /## Rejected fixes[\s\S]*\| users \| 2 \| needs_human \| quality gate ERROR: new_security_rating=5/);
  assert.match(md, /## Skipped[\s\S]*\| docs \| flagged file is test code \|/);
  const unfinished = md.split("## Unfinished")[1]!.split("## ")[0]!;
  assert.match(unfinished, /\| lines \| fixing \|/);
  assert.match(unfinished, /\| redirect \| discarded \| 1 \| regression FAIL \|/);
  assert.ok(!unfinished.includes("greet"));
  assert.match(md, /Resumes after a crash or restart: 1/);
  assert.match(md, /\| fixer\(tirion\) \| 2 \| 1500 \| 300 \| 0\.0300 \| 1\.5 min \|/);
});

test("folders outside the root are refused before anything is read or written", () => {
  const root = tmp();
  assert.equal(confineToRoot(root, "reports"), join(root, "reports"));
  assert.equal(confineToRoot(root, "."), root);
  for (const bad of ["..", join("..", "x"), tmpdir()]) {
    assert.throws(() => confineToRoot(root, bad), ReportPathError, bad);
  }
  assert.throws(() => buildReport({ stateDir: "..", runId: RUN, root }), ReportPathError);
  assert.throws(() => writeReport({ stateDir: ".", runsDir: ".", runId: RUN, root, reportsDir: join("..", "out") }), ReportPathError);
});

test("an empty run still produces a report that says so", () => {
  const md = renderMarkdown(buildReport({ stateDir: join(tmp(), "missing"), runsDir: tmp(), runId: "none", root: ROOT }), {});
  assert.match(md, /\| 0 \| 0 \| 0 \| 0 \| 0 \|/);
  assert.match(md, /## PRs ready for review\n\nNone\./);
});

test("writeReport writes markdown and JSON with secrets redacted", () => {
  const { stateDir, runsDir } = setup();
  const secret = "ghp_abcdefghijklmnop123";
  writeFileSync(join(stateDir, "leak.state.json"), JSON.stringify(state("leak", "needs_human", { last_error: `push denied for ${secret}` })));
  const reportsDir = join(tmp(), "reports");
  const out = writeReport({ stateDir, runsDir, runId: RUN, reportsDir, root: ROOT, env: { GITHUB_TOKEN: secret } });
  const md = readFileSync(out.markdownPath, "utf8");
  const json = readFileSync(out.jsonPath, "utf8");
  assert.match(md, /# NightWatch Morning Security Report: night-1/);
  assert.ok(!md.includes(secret) && !json.includes(secret));
  assert.equal((JSON.parse(json) as { counts: { total: number } }).counts.total, 6);
});
