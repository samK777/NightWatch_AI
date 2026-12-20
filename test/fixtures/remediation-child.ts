// Child process for the crash/resume test (recipe 39 style). It runs (or resumes) the remediation
// workflow with a Fixer that makes a clean branch, leaves a PARTIAL commit on it, appends a marker to
// the effects file and then hangs, so the parent can kill it with SIGKILL mid-fix.
//
// Usage: node remediation-child.ts '<json>' with {mode: "run"|"resume", stateDir, runsDir, effects,
// repoDir, worktreeRoot, runId, finding}.
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { FindingRecord, ResultRecord } from "../../src/contracts.ts";
import type { FixerConfig } from "../../src/fixer.ts";
import { prepareCleanBranch } from "../../src/fixer.ts";
import { gitBin, resolveAllowedDir, resolveInside, safeEnv } from "../../src/paths.ts";
import type { RemediationOptions } from "../../src/remediation.ts";
import { resumeRemediation, runRemediation } from "../../src/remediation.ts";

const args = JSON.parse(process.argv[2]) as {
  mode: "run" | "resume";
  stateDir: string;
  runsDir: string;
  effects: string;
  repoDir: string;
  worktreeRoot: string;
  runId: string;
  finding: FindingRecord;
};
// The effects file must be a plain file in a folder under the working directory or the temp folder.
const effectsFile = resolveInside(resolveAllowedDir(dirname(args.effects)), basename(args.effects));
const effect = (op: string) => appendFileSync(effectsFile, `${JSON.stringify({ op, pid: process.pid })}\n`);
const GIT = gitBin();
const fixer: FixerConfig = { repoDir: args.repoDir, worktreeRoot: args.worktreeRoot, baseRef: "main", timeoutMs: 20_000 };

const opts: RemediationOptions = {
  stateDir: args.stateDir,
  runsDir: args.runsDir,
  runId: args.runId,
  fixer,
  finding: args.finding,
  deps: {
    validate: (finding, ctx): ResultRecord => {
      effect("validate");
      const ts = ctx.now().toISOString();
      return {
        ts,
        run_id: ctx.runId,
        finding_id: finding.key,
        agent: "validator",
        step: ctx.step,
        outcome: "ok",
        next_status: "fixing",
        reason: "reachable from src/server.js",
        verdict: "confirmed",
        evidence: [],
        tokens_in: 0,
        tokens_out: 0,
        cost: 0,
        duration_ms: 0,
      };
    },
    fix: async (finding) => {
      const { worktree } = prepareCleanBranch(fixer, finding.key, args.runId);
      writeFileSync(join(worktree, "partial.txt"), "half-done work from the killed run\n");
      execFileSync(GIT, ["-C", worktree, "add", "-A"], { env: safeEnv() });
      execFileSync(GIT, ["-C", worktree, "commit", "-q", "-m", "partial"], { env: safeEnv() });
      effect("fix");
      // Never answers; the interval keeps the process alive until the parent kills it.
      return new Promise(() => setInterval(() => undefined, 1_000));
    },
  },
};

if (args.mode === "run") await runRemediation(args.finding, opts);
else await resumeRemediation(args.finding.key, opts);
effect("child-finished");
