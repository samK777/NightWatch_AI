/**
 * Security & Quality Auditor: the step after the Remediation workflow (src/remediation.ts). For one finding
 * it decides whether the fix may become a PR.
 *
 *   1. readiness  the handoff must show validation, fix, regression and guard rails all passed for one
 *                 commit on fix/<id> (src/audit/handoff.ts). Otherwise: reject, without calling SonarQube.
 *   2. sonar      the tested commit is re-analysed (src/audit/scanner.ts): the original issue must be gone,
 *                 no new security issue may appear and the quality gate must be OK. Regression results are
 *                 read from the handoff (Docker BASE vs BRANCH already ran), not re-run.
 *   3. decide     pass   -> ready for the PR step; status stays "auditing".
 *                 reject -> applyFailure: branch discarded, "discarded" (Omega retries the whole cycle with
 *                           the reason in last_error) or "needs_human" on the MAX_ATTEMPTS-th failure.
 *                 blocked-> the audit itself could not run (Sonar not configured, scanner/server failure):
 *                           "needs_human", branch kept, no attempt used up.
 *
 * Crash safety: the decision is written atomically to <stateDir>/<finding>.audit.json before any effect.
 * A rerun for the same run and commit reuses it, so SonarQube is not asked twice and a failure is never
 * counted twice (the new state is computed from the attempts saved with the decision).
 *
 * Shared files (contracts, remediation, runlog, guardrails) are only imported, never changed.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { discardBranch } from "../fixer.ts";
import { resolveInside } from "../paths.ts";
import type { FindingRecord, FindingState, Outcome, ResultRecord } from "../contracts.ts";
import { applyFailure, fixBranchName, newFindingState, parseResultRecord } from "../contracts.ts";
import type { RemediationHandoff } from "../remediation.ts";
import { readFindingState, statePath, writeJsonAtomic } from "../remediation.ts";
import { RunLog } from "../runlog.ts";
import type { AuditConfig } from "./config.ts";
import { checkReadyForAudit } from "./handoff.ts";
import type { ReanalyzeInput } from "./scanner.ts";
import { defaultRunGit, reanalyze } from "./scanner.ts";
import { SonarError, sonarFailures } from "./sonar.ts";
import type { AuditDecision, AuditInput, SonarEvidence } from "./types.ts";
import { AUDIT_AGENTS } from "./types.ts";

/** The Auditor's place in the audit stage: auditor, then PR. */
export const AUDIT_STEP = "1 of 2";
/** Extra SonarQube attempts after an API error or timeout. */
export const DEFAULT_SONAR_RETRIES = 1;

export interface AuditDeps {
  reanalyze(input: ReanalyzeInput, cfg: AuditConfig): Promise<SonarEvidence>;
  /** Deletes a rejected fix branch and its worktree. */
  discard(repoDir: string, branch: string): void;
  now(): Date;
}

export interface AuditOptions {
  /** Same folder the Remediation workflow uses for <finding>.state.json. */
  stateDir: string;
  /** Run-log folder; default "runs". */
  runsDir?: string;
  /** Clone of the scanned repository that holds the fix branch. */
  repoDir: string;
  /** Only the configured fixer's worktree root is eligible for rejection cleanup. */
  worktreeRoot?: string;
  config: AuditConfig;
  deps?: Partial<AuditDeps>;
  sonarRetries?: number;
  /** Environment used for redaction in the run log; default process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface AuditOutcome {
  decision: AuditDecision;
  result: ResultRecord;
  state: FindingState;
  /** True when a saved decision was reused after a restart. */
  resumed: boolean;
}

/** What is saved before any effect, so a restart repeats the effects and never the decision. */
interface AuditRecord {
  run_id: string;
  finding_id: string;
  commit: string | null;
  /** FindingState.attempts when the decision was made. */
  attempts_before: number;
  decision: AuditDecision;
  result: ResultRecord;
  /** True once the state, branch and log effects are done. */
  applied: boolean;
}

export function auditRecordPath(stateDir: string, findingId: string): string {
  return statePath(stateDir, findingId).replace(/\.state\.json$/, ".audit.json");
}

function readAuditRecord(path: string): AuditRecord | null {
  if (!existsSync(path)) return null;
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as AuditRecord;
    return v && typeof v === "object" && v.decision && v.result ? v : null;
  } catch {
    return null;
  }
}

/** Worktree folders that have `branch` checked out, the main worktree excluded. */
export function worktreesFor(porcelain: string, branch: string): string[] {
  const blocks = porcelain.split(/\r?\n\r?\n/).filter((b) => b.trim() !== "");
  const out: string[] = [];
  for (const block of blocks.slice(1)) {
    const lines = block.split(/\r?\n/);
    const wt = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (wt && lines.includes(`branch refs/heads/${branch}`)) out.push(wt);
  }
  return out;
}

/** A branch name alone never proves ownership. Missing branches are safe to replay. */
export function discardFixBranch(repoDir: string, branch: string, audit?: { worktreeRoot?: string; runId: string; findingId: string; commit: string | null }): void {
  if (!branch.startsWith("fix/")) throw new Error(`refusing to discard '${branch}': only fix/<id> branches`);
  if (!defaultRunGit(repoDir, ["branch", "--list", branch]).trim()) return;
  if (!audit?.worktreeRoot || !audit.commit) throw new Error(`missing fixer ownership context for ${branch}`);
  const { worktreeRoot, runId, findingId, commit } = audit;
  const worktree = resolveInside(realpathSync(worktreeRoot), branch.replace("/", "-"));
  discardBranch({ repoDir, worktreeRoot }, branch, worktree, runId, { findingId, commit });
}

const defaultDeps = (input: AuditInput, opts: AuditOptions): AuditDeps => ({
  reanalyze: (input, cfg) => reanalyze(input, cfg),
  discard: (repoDir, branch) => discardFixBranch(repoDir, branch, {
    worktreeRoot: opts.worktreeRoot, runId: input.run_id, findingId: input.finding.key, commit: input.handoff.commit,
  }),
  now: () => new Date(),
});

type SonarStep = { evidence: SonarEvidence } | { error: SonarError };

async function runSonar(deps: AuditDeps, input: ReanalyzeInput, cfg: AuditConfig, retries: number): Promise<SonarStep> {
  for (let attempt = 0; ; attempt++) {
    try {
      return { evidence: await deps.reanalyze(input, cfg) };
    } catch (e) {
      const err = e instanceof SonarError ? e : new SonarError("api", e instanceof Error ? e.message : String(e));
      const transient = err.kind === "api" || err.kind === "timeout";
      if (!transient || attempt >= retries) return { error: err };
    }
  }
}

interface Verdict {
  decision: AuditDecision;
  outcome: Outcome;
  reason: string;
  evidence: string[];
}

async function decide(input: AuditInput, opts: AuditOptions, deps: AuditDeps): Promise<Verdict> {
  const { finding, handoff } = input;
  const base: Omit<AuditDecision, "verdict" | "reasons"> = {
    finding_id: finding.key,
    branch: handoff.branch,
    commit: handoff.commit,
    regression_summary: handoff.regression?.summary ?? null,
    sonar: null,
  };

  const ready = checkReadyForAudit(handoff);
  const reasons = [...ready.reasons];
  if (handoff.finding_id !== finding.key) reasons.unshift(`handoff is for '${handoff.finding_id}', not '${finding.key}'`);
  if (reasons.length > 0) {
    return {
      decision: { ...base, verdict: "reject", reasons },
      outcome: "fail",
      reason: `not ready for audit: ${reasons[0]}`,
      evidence: reasons,
    };
  }

  const branch = handoff.branch as string;
  const commit = handoff.commit as string;
  const r = await runSonar(deps, { repoDir: opts.repoDir, finding, branch, commit }, opts.config, opts.sonarRetries ?? DEFAULT_SONAR_RETRIES);

  if ("error" in r) {
    const why = `SonarQube ${r.error.kind}: ${r.error.message}`;
    if (r.error.kind === "integrity") {
      return { decision: { ...base, verdict: "reject", reasons: [why] }, outcome: "fail", reason: why, evidence: [why] };
    }
    return {
      decision: { ...base, verdict: "blocked", reasons: [why] },
      outcome: "needs_human",
      reason: `audit could not run, branch ${branch} kept for a human: ${why}`,
      evidence: [why],
    };
  }

  const e = r.evidence;
  const sonarEvidence = [
    `branch ${branch} at ${e.commit.slice(0, 12)}`,
    `regression: ${base.regression_summary ?? "none"}`,
    `quality gate ${e.quality_gate}`,
    ...(e.analysis_task_id ? [`analysis ${e.analysis_task_id}`] : []),
    ...(e.dashboard_url ? [e.dashboard_url] : []),
  ];
  const failures = sonarFailures(e);
  if (failures.length > 0) {
    return {
      decision: { ...base, sonar: e, verdict: "reject", reasons: failures },
      outcome: "fail",
      reason: `SonarQube rejects the fix: ${failures.join("; ")}`,
      evidence: [...failures, ...sonarEvidence],
    };
  }
  return {
    decision: { ...base, sonar: e, verdict: "pass", reasons: [] },
    outcome: "ok",
    reason: "SonarQube confirms the fix: original issue gone, no new security issues, quality gate OK; ready for PR",
    evidence: sonarEvidence,
  };
}

/** The finding's state after the decision; computed from the saved attempts so it is safe to repeat. */
function nextState(rec: AuditRecord, current: FindingState, now: Date): FindingState {
  const ts = now.toISOString();
  const d = rec.decision;
  if (d.verdict === "reject") return applyFailure({ ...current, attempts: rec.attempts_before }, rec.result.reason, now);
  if (d.verdict === "blocked") return { ...current, attempts: rec.attempts_before, status: "needs_human", last_error: rec.result.reason, updated_at: ts };
  return { ...current, attempts: rec.attempts_before, status: "auditing", branch: d.branch, last_error: null, updated_at: ts };
}

/** Audits one finding's fix. Never throws for a bad fix or a Sonar problem; those become the decision. */
export async function runAudit(input: AuditInput, opts: AuditOptions): Promise<AuditOutcome> {
  const deps: AuditDeps = { ...defaultDeps(input, opts), ...opts.deps };
  const { finding } = input;
  const recPath = auditRecordPath(opts.stateDir, finding.key);
  const log = new RunLog({ dir: opts.runsDir ?? "runs", runId: input.run_id, now: () => deps.now(), env: opts.env });
  const current = readFindingState(opts.stateDir, finding.key) ?? { ...newFindingState(input.run_id, finding.key, deps.now()), attempts: input.attempts };

  let rec = readAuditRecord(recPath);
  const resumed = rec !== null && rec.run_id === input.run_id && rec.finding_id === finding.key && rec.commit === input.handoff.commit;
  if (!resumed || rec === null) {
    const t0 = deps.now().getTime();
    const v = await decide(input, opts, deps);
    const end = deps.now();
    const result = parseResultRecord(
      resultRecord(input, finding, v, end, Math.max(0, end.getTime() - t0)),
    );
    rec = { run_id: input.run_id, finding_id: finding.key, commit: input.handoff.commit, attempts_before: current.attempts, decision: v.decision, result, applied: false };
    writeJsonAtomic(recPath, rec);
  }

  const now = deps.now();
  const state = rec.applied ? current : nextState(rec, current, now);
  if (!rec.applied) {
    let discardNote = "";
    const own = rec.decision.branch !== null && safeBranch(finding) === rec.decision.branch;
    if (rec.decision.verdict === "reject" && own) {
      try {
        deps.discard(opts.repoDir, rec.decision.branch as string);
      } catch (e) {
        discardNote = `; could not discard ${rec.decision.branch}: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    // The result's next_status is the state this decision actually led to (discarded or needs_human).
    rec = { ...rec, result: { ...rec.result, next_status: state.status } };
    writeJsonAtomic(statePath(opts.stateDir, finding.key), state);
    log.write(
      {
        agent: AUDIT_AGENTS.auditor,
        finding_id: finding.key,
        step: AUDIT_STEP,
        action: `audit ${rec.decision.verdict}`,
        result: `${rec.result.reason}${discardNote}`,
        duration_ms: rec.result.duration_ms,
      },
      `audit ${rec.decision.verdict} ${finding.key} -> ${state.status}: ${rec.result.reason}${discardNote}`,
    );
    rec = { ...rec, applied: true };
    writeJsonAtomic(recPath, rec);
  }
  return { decision: rec.decision, result: { ...rec.result, next_status: state.status }, state, resumed };
}

function safeBranch(finding: FindingRecord): string | null {
  try {
    return fixBranchName(finding.key);
  } catch {
    return null;
  }
}

function resultRecord(input: AuditInput, finding: FindingRecord, v: Verdict, end: Date, durationMs: number): ResultRecord {
  return {
    ts: end.toISOString(),
    run_id: input.run_id,
    finding_id: finding.key,
    agent: AUDIT_AGENTS.auditor,
    step: AUDIT_STEP,
    outcome: v.outcome,
    // Provisional; runAudit replaces it with the status the state actually moves to.
    next_status: v.outcome === "ok" ? "auditing" : v.outcome === "needs_human" ? "needs_human" : "discarded",
    reason: v.reason,
    evidence: v.evidence,
    tokens_in: 0,
    tokens_out: 0,
    cost: 0,
    duration_ms: durationMs,
  };
}

/** Convenience for callers holding a RemediationHandoff: builds the AuditInput. */
export function auditInputFrom(runId: string, finding: FindingRecord, handoff: RemediationHandoff, attempts: number): AuditInput {
  return { run_id: runId, finding, handoff, attempts };
}
