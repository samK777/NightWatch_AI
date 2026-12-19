/** Regression fault injection, NOT a live Tirion D2 run. Run from the crew root. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitBin, safeEnv } from "../src/paths.ts";
import type { RemediationResult } from "../src/remediation.ts";

const source = resolve(".e2e/target");
const root = mkdtempSync(join(tmpdir(), "nw-escalation-"));
const target = join(root, "target");
const run = `standin-escalation-${randomUUID()}`;
const GIT = gitBin();
const git = (...args: string[]) => execFileSync(GIT, ["-C", target, ...args], { encoding: "utf8", timeout: 30000, env: safeEnv() }).trim();

try {
  // The real fix branch in the developer's clone must survive this destructive cleanup test.
  execFileSync(GIT, ["clone", "--quiet", "--no-local", "--single-branch", "--branch", "main", source, target], { timeout: 30000, env: safeEnv() });
  console.log(`STAND-IN fixer, not Tirion; real Docker regression test. BASE ${git("rev-parse", "HEAD")}`);
  console.log(`Log: runs/${run}.jsonl`);
  let previous: string | null = null;
  for (const [index, status] of ["discarded", "needs_human"].entries()) {
    // Separate processes share saved state. Neither is told the number of prior attempts.
    const output = execFileSync(process.execPath, ["scripts/e2e.ts", "--finding", "greet", "--fixer", "standin-break-test",
      "--target", target, "--worktrees", join(root, "worktrees"), "--state", join(root, "state"), "--run-id", run],
      { encoding: "utf8", timeout: 660000 });
    process.stdout.write(output);
    const result: RemediationResult = JSON.parse(output.slice(output.indexOf("\n") + 1));
    assert.equal(result.finding_id, "e2e-greet-s2076");
    assert.ok(result.workflowRunId && result.workflowRunId !== previous);
    previous = result.workflowRunId;
    assert.equal(result.error, null);
    assert.equal(result.attempts, index + 1);
    assert.equal(result.status, status);
    assert.equal(result.regression?.verdict, "FAIL");
    assert.ok(result.regression.reasons.some(reason => reason.includes("passed on BASE and failed on BRANCH")));
    assert.equal(result.guard, null);
    assert.equal(result.branch, null);
    assert.equal(git("branch", "--list", "fix/*"), "");
    assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
    console.log(`Verified attempt ${result.attempts}: ${result.status}; no fix branch or worktree left`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
