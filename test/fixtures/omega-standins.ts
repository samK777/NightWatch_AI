// Stand-in dependencies shared by test/omega.test.ts and the crash child (omega-child.ts): scripted
// Validator, Fixer, regression, guard rails and SonarQube re-analysis. No Docker, Tirion or network.
import type { AuditDeps } from "../../src/audit/auditor.ts";
import type { SonarEvidence, SonarIssue } from "../../src/audit/types.ts";
import type { FindingRecord, ResultRecord } from "../../src/contracts.ts";
import type { FixResult } from "../../src/fixer.ts";
import type { RemediationDeps, StepContext } from "../../src/remediation.ts";

export function finding(key: string): FindingRecord {
  return {
    key,
    rule: "javascript:S2076",
    type: "VULNERABILITY",
    severity: "CRITICAL",
    file: "src/run.js",
    line_range: { start: 1, end: 1 },
    message: "Change this code to not construct the OS command from user-controlled data.",
    cwe: ["78"],
  };
}

/** A different commit SHA for every fix call, as a real retry produces. */
export const commitFor = (n: number): string => `abc123${String(n).padStart(34, "0")}`;

export interface Behaviour {
  validate?(key: string, n: number): "confirmed" | "low_risk_skip" | "needs_human";
  fix?(key: string, n: number): "ok" | "fail" | "throw" | "kill";
  /** SonarQube's answer for the n-th re-analysis of a finding: "pass", "still_there" or an Error to throw. */
  sonar?(key: string, n: number): "pass" | "still_there" | Error;
  /** Called with "<step>:<key>" for every dependency call, e.g. to write an effects file. */
  onCall?(op: string): void;
  fixDelayMs?: number;
}

export interface Calls {
  validate: Record<string, number>;
  fix: Record<string, number>;
  reanalyze: Record<string, number>;
  discarded: string[];
  /** Branch and commit the Auditor asked SonarQube about, in call order. */
  reanalyzed: { key: string; branch: string; commit: string }[];
  /** Most fixes running at the same time. */
  peak: number;
}

function result(ctx: StepContext, key: string, over: Partial<ResultRecord>): ResultRecord {
  return {
    ts: ctx.now().toISOString(),
    run_id: ctx.runId,
    finding_id: key,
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

const bump = (m: Record<string, number>, k: string): number => (m[k] = (m[k] ?? 0) + 1);

export function standIns(b: Behaviour = {}): { remediation: RemediationDeps; audit: Partial<AuditDeps>; calls: Calls } {
  const calls: Calls = { validate: {}, fix: {}, reanalyze: {}, discarded: [], reanalyzed: [], peak: 0 };
  let running = 0;
  const remediation: RemediationDeps = {
    validate: (f, ctx) => {
      const n = bump(calls.validate, f.key);
      b.onCall?.(`validate:${f.key}`);
      const verdict = b.validate?.(f.key, n) ?? "confirmed";
      if (verdict === "low_risk_skip") return result(ctx, f.key, { verdict, outcome: "skip", next_status: "skipped", reason: "test-only code" });
      if (verdict === "needs_human") return result(ctx, f.key, { verdict, outcome: "needs_human", next_status: "needs_human", reason: "cannot decide" });
      return result(ctx, f.key, { verdict });
    },
    fix: async (f, ctx): Promise<FixResult> => {
      const n = bump(calls.fix, f.key);
      b.onCall?.(`fix:${f.key}`);
      const how = b.fix?.(f.key, n) ?? "ok";
      if (how === "kill") {
        process.kill(process.pid, "SIGKILL");
        return new Promise<never>(() => {});
      }
      if (how === "throw") throw new Error("tirion crashed");
      running++;
      calls.peak = Math.max(calls.peak, running);
      try {
        if (b.fixDelayMs) await new Promise((r) => setTimeout(r, b.fixDelayMs));
      } finally {
        running--;
      }
      if (how === "fail") {
        return { result: result(ctx, f.key, { agent: "fixer(tirion)", outcome: "fail", next_status: "discarded", reason: "tirion made no usable change" }), branch: null, worktree: null, commit: null, tirion: null } as unknown as FixResult;
      }
      return {
        result: result(ctx, f.key, { agent: "fixer(tirion)", next_status: "testing", reason: "tirion patched src/run.js" }),
        branch: `fix/${f.key}`,
        worktree: null,
        commit: commitFor(n),
        tirion: null,
      } as unknown as FixResult;
    },
    regress: () => ({ verdict: "PASS", reasons: [], summary: "PASS | BASE 3 passed, BRANCH 3 passed" }),
    guard: () => ({ ok: true, violations: [] }),
    discard: () => {},
    now: () => new Date("2026-12-19T03:00:00Z"),
  };

  const audit: Partial<AuditDeps> = {
    reanalyze: async (input): Promise<SonarEvidence> => {
      const key = input.finding.key;
      const n = bump(calls.reanalyze, key);
      calls.reanalyzed.push({ key, branch: input.branch, commit: input.commit });
      b.onCall?.(`reanalyze:${key}`);
      const how = b.sonar?.(key, n) ?? "pass";
      if (how instanceof Error) throw how;
      const still: SonarIssue = { key: "B1", rule: input.finding.rule, type: "VULNERABILITY", file: input.finding.file, line: 1, severity: "CRITICAL", status: "OPEN", message: "m" };
      return {
        branch: input.branch,
        commit: input.commit,
        analysis_task_id: `T-${key}-${n}`,
        original_still_present: how === "still_there" ? still : null,
        new_security_issues: [],
        quality_gate: "OK",
        failed_conditions: [],
        dashboard_url: `https://sonarcloud.io/dashboard?id=p&branch=${encodeURIComponent(input.branch)}`,
      };
    },
    discard: (_repoDir, branch) => {
      calls.discarded.push(branch);
    },
  };
  return { remediation, audit, calls };
}
