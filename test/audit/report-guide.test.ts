import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describeFinding } from "../../src/audit/report-guide.ts";
import type { FindingReport } from "../../src/audit/reporter.ts";
import type { RunLogEntry } from "../../src/runlog.ts";

const finding: FindingReport = {
  finding_id: "case1", status: "needs_human", attempts: 0, restarts: 0, branch: null,
  last_error: null, file: null, rule: null, title: null, pr_url: null, proposal_path: null, audit: null, severity: null,
};

test("the PDF explains historical Docker stops without borrowing evidence from other runs", t => {
  const dir = mkdtempSync(join(tmpdir(), "report-guide-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = { run_id: "night", finding: { key: "case1", rule: "docker:S6471", file: "Dockerfile", line_range: { start: 1 } } };
  writeFileSync(join(dir, "case1.checkpoint.json"), JSON.stringify({ workflowRunId: "a", checkpoint: { state: { input } } }));
  const entries: RunLogEntry[] = [{ run_id: "night", finding_id: "case1", agent: "validator", action: "handoff validate",
    result: "needs_human -> needs_human: reachability analysis supports JS/TS files only", ts: "", step: "1 of 4", duration_ms: 1, cost: 0, tokens_in: 0, tokens_out: 0 }];
  const issue = describeFinding(finding, "night", dir, entries);
  assert.equal(issue.location, "Dockerfile:1");
  assert.match(issue.outcome, /before trying a fix/);
  assert.match(issue.action, /limited user/);
  assert.deepEqual(issue.checks, []);
  const other = describeFinding(finding, "other", dir, entries);
  assert.equal(other.rule, "Unknown rule");
  assert.match(other.outcome, /No reason was recorded/);
});
