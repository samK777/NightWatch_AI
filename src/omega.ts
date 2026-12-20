/**
 * Central Omega coordinator: the loop that takes findings from the Hunter and drives each one through
 * Validation & Remediation (src/remediation.ts) and the Auditor (src/audit/auditor.ts).
 *
 *   Hunter findings -> parseFindingRecord -> queue (one item per finding, independent)
 *     -> route by saved state:  run | retry (runRemediation)   resume (resumeRemediation)   terminal (nothing)
 *     -> status "auditing"  -> runAudit (re-analysis on SonarQube/SonarCloud, then pass / reject / blocked)
 *     -> pass and options.pr set  -> runPr (src/audit/pr.ts): draft PR or local proposal, never a merge
 *     -> options.report set       -> Morning Report rewritten after every finding and once at the end
 *     -> "discarded" findings with attempts left go to the back of the queue for another pass.
 *
 * Rules this file keeps:
 *  - One finding never stops another. Every finding runs inside its own try/catch; needs_human, skipped,
 *    discarded and unexpected errors are recorded and the loop moves on. Nothing waits for a human.
 *  - Crash recovery lives in the saved <finding>.state.json and <finding>.checkpoint.json of the Remediation
 *    workflow, plus the Auditor's <finding>.audit.json, all in one stateDir. The coordinator keeps no state of
 *    its own: after a restart, calling runOmega again with the same findings and stateDir picks every finding
 *    up where it stopped.
 *  - runRemediation deletes a finding's checkpoint, so it is only called for a new or discarded finding.
 *    A finding that was in flight when the process died always goes through resumeRemediation.
 *  - Terminal findings (pr_opened, needs_human, skipped) are never touched again.
 *  - A failing PR or report step is logged and never stops the loop. A finding whose PR step threw stays at
 *    "auditing" (with the error in last_error), so the next run resumes it and tries the PR step again.
 *
 * Shared files (contracts, remediation, auditor, runlog) are only imported, never changed.
 */
import type { AuditOptions, AuditOutcome } from "./audit/auditor.ts";
import { auditInputFrom, runAudit } from "./audit/auditor.ts";
import type { AuditConfig } from "./audit/config.ts";
import type { PrDeps, PrInput, PrOptions, PrOutcome } from "./audit/pr.ts";
import { runPr } from "./audit/pr.ts";
import type { MorningReport, WriteReportOptions } from "./audit/reporter.ts";
import { reportHeadline, writeReport } from "./audit/reporter.ts";
import type { AuditInput } from "./audit/types.ts";
import type { FindingRecord, FindingState, FindingStatus } from "./contracts.ts";
import { ContractError, MAX_ATTEMPTS, isRetryable, isTerminal, parseFindingRecord } from "./contracts.ts";
import { isSafeId } from "./paths.ts";
import type { RemediationOptions, RemediationResult } from "./remediation.ts";
import { readFindingState, readSavedCheckpoint, resumeRemediation, runRemediation, statePath, writeJsonAtomic } from "./remediation.ts";
import { RunLog } from "./runlog.ts";

/** What the coordinator did with a finding in one pass. */
export type OmegaRoute = "run" | "retry" | "resume" | "terminal";

export const OMEGA_DISPOSITIONS = [
  "ready_for_pr", // fixed, tested, guarded and audited: status stays "auditing" (no PR step set, or it threw)
  "pr_opened", // terminal: a draft PR or local proposal was delivered, now or in an earlier run
  "needs_human", // terminal
  "skipped", // terminal
  "discarded", // failed with attempts left; the next run retries it
  "failed", // an unexpected error or a failed workflow; saved state is kept and the next run resumes it
  "invalid", // not a valid FindingRecord; never queued
  "duplicate", // same key twice in one batch; only the first is queued
] as const;
export type OmegaDisposition = (typeof OMEGA_DISPOSITIONS)[number];

export interface OmegaFindingOutcome {
  finding_id: string;
  disposition: OmegaDisposition;
  /** The finding's saved status at the end of this call; null for invalid and duplicate entries. */
  status: FindingStatus | null;
  /** One entry per pass this call made over the finding. */
  routes: OmegaRoute[];
  /** The last Remediation result, null when no remediation ran (terminal, invalid, duplicate). */
  remediation: RemediationResult | null;
  /** The last Auditor outcome, null when the finding never reached the Auditor in this call. */
  audit: AuditOutcome | null;
  /** The PR step's outcome, null when it did not run in this call (or threw; see error). */
  pr: PrOutcome | null;
  error: string | null;
}

/** The last Morning Report the coordinator wrote. */
export interface OmegaReport {
  markdown_path: string;
  json_path: string;
  /** Line 1 of the markdown: "Closed X of Y findings. Z need you." */
  headline: string;
}

export interface OmegaSummary {
  run_id: string;
  /** In the order the Hunter sent them. */
  outcomes: OmegaFindingOutcome[];
  counts: Record<OmegaDisposition, number>;
  /** The final Morning Report; null when options.report is not set or the last write failed. */
  report: OmegaReport | null;
  /** Why the last report write failed, if it did. */
  report_error: string | null;
}

/** The side-effecting parts of the coordinator; tests pass stand-ins, the defaults call the real modules. */
export interface OmegaDeps {
  run(finding: FindingRecord, opts: RemediationOptions): Promise<RemediationResult>;
  resume(findingId: string, opts: RemediationOptions): Promise<RemediationResult>;
  audit(input: AuditInput, opts: AuditOptions): Promise<AuditOutcome>;
  pr(input: PrInput, opts: PrOptions): Promise<PrOutcome>;
  report(opts: WriteReportOptions): { report: MorningReport; markdownPath: string; jsonPath: string };
  now(): Date;
}

/** The PR step after an Auditor pass; see src/audit/pr.ts. */
export interface OmegaPrOptions {
  /** GitHub settings and proposalsDir; default audit.config. */
  config?: AuditConfig;
  /** Push destination; default from the config (see runPr). */
  remote?: string;
  /** Stand-ins for fetch, push and git (tests). */
  deps?: Partial<PrDeps>;
}

/** The Morning Report; see src/audit/reporter.ts. */
export interface OmegaReportOptions {
  reportsDir: string;
  /** Every report folder must be inside this one; default the current directory. */
  root?: string;
  /** The run the report covers; default options.runId or the run id this call makes. */
  runId?: string;
}

export interface OmegaOptions {
  /** Shared by Remediation (<finding>.checkpoint.json, .state.json) and the Auditor (<finding>.audit.json). */
  stateDir: string;
  /** Run-log folder; default "runs". */
  runsDir?: string;
  /**
   * The night-shift run id. When omitted, a new one is made for new and retried findings, and a resumed
   * finding keeps the run id saved in its checkpoint.
   */
  runId?: string;
  /** Fixer, validator, sandbox and stand-in deps of the Remediation workflow. */
  remediation?: Pick<RemediationOptions, "fixer" | "validator" | "sandbox" | "deps">;
  /** The Auditor's config. repoDir defaults to remediation.fixer.repoDir (the scanned repository's clone). */
  audit: Omit<AuditOptions, "stateDir" | "runsDir" | "env" | "repoDir" | "worktreeRoot"> & { repoDir?: string };
  /** Findings worked on at the same time; default 1 (the sandbox, worktrees and scanner are heavy). */
  concurrency?: number;
  /** Set to deliver a PR for every audited pass. Omitted: findings stop at ready_for_pr (status auditing). */
  pr?: OmegaPrOptions;
  /** Set to rewrite the Morning Report after every finding and at the end. */
  report?: OmegaReportOptions;
  /** Environment used for redaction in the run log; default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Let the current stage settle, but do not dispatch further stages, findings or retries. */
  shouldStop?: () => boolean;
  deps?: Partial<OmegaDeps>;
}

/** Position in the log's "k of n" step field: the coordinator is one step around the workflow's own. */
const LOG_STEP = "1 of 1";

const defaultDeps = (): OmegaDeps => ({
  run: runRemediation,
  resume: resumeRemediation,
  audit: runAudit,
  pr: runPr,
  report: writeReport,
  now: () => new Date(),
});

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Where a finding goes next, from its saved files only:
 *  - nothing saved                      -> run (a checkpoint without a state file still resumes)
 *  - pr_opened / needs_human / skipped  -> terminal, no work
 *  - discarded with attempts left       -> retry (a fresh run; attempts are read from the saved state)
 *  - anything else (queued, validating, fixing, testing, auditing) -> resume
 */
export function chooseRoute(state: FindingState | null, hasCheckpoint: boolean): OmegaRoute {
  if (state === null) return hasCheckpoint ? "resume" : "run";
  if (isTerminal(state.status)) return "terminal";
  if (state.status === "discarded") return isRetryable(state) ? "retry" : "terminal";
  return "resume";
}

function dispositionOf(o: OmegaFindingOutcome): OmegaDisposition {
  switch (o.status) {
    case "pr_opened":
    case "needs_human":
    case "skipped":
    case "discarded":
      return o.status;
    case "auditing":
      return o.audit?.decision.verdict === "pass" ? "ready_for_pr" : "failed";
    default:
      return "failed";
  }
}

/** Runs fn over items with at most `limit` in flight; fn must not throw. */
async function pool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function emptyCounts(): Record<OmegaDisposition, number> {
  return Object.fromEntries(OMEGA_DISPOSITIONS.map((d) => [d, 0])) as Record<OmegaDisposition, number>;
}

/**
 * Takes the Hunter's findings through remediation and audit. Never throws for a bad finding or a failing
 * step (those become outcomes); it throws only for unusable options (no repoDir, a bad concurrency).
 */
export async function runOmega(rawFindings: unknown, opts: OmegaOptions): Promise<OmegaSummary> {
  if (!Array.isArray(rawFindings)) throw new TypeError("findings must be an array of FindingRecord");
  const concurrency = opts.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be an integer >= 1");
  const repoDir = opts.audit.repoDir ?? opts.remediation?.fixer?.repoDir;
  if (!repoDir) throw new TypeError("the Auditor needs a repoDir: set audit.repoDir or remediation.fixer.repoDir");

  const deps: OmegaDeps = { ...defaultDeps(), ...opts.deps };
  const runsDir = opts.runsDir ?? "runs";
  const newRunId = opts.runId ?? `run-${deps.now().toISOString().replace(/[:.]/g, "-")}`;
  const log = new RunLog({ dir: runsDir, runId: newRunId, now: () => deps.now(), env: opts.env });
  const note = (finding_id: string, action: string, result: string): void => {
    try {
      log.write({ agent: "system", finding_id, step: LOG_STEP, action, result });
    } catch {
      // A log problem must never stop the loop.
    }
  };

  const remediationOpts = (resume: boolean): RemediationOptions => ({
    stateDir: opts.stateDir,
    runsDir,
    ...opts.remediation,
    ...(opts.env ? { env: opts.env } : {}),
    // A resumed finding keeps the run id in its checkpoint unless the caller named one.
    ...(resume ? (opts.runId ? { runId: opts.runId } : {}) : { runId: newRunId }),
  });
  const auditOpts: AuditOptions = {
    ...opts.audit,
    worktreeRoot: opts.remediation?.fixer?.worktreeRoot,
    stateDir: opts.stateDir,
    runsDir,
    repoDir,
    ...(opts.env ? { env: opts.env } : {}),
  };
  const prOpts: PrOptions | null = opts.pr
    ? {
        stateDir: opts.stateDir,
        runsDir,
        repoDir,
        config: opts.pr.config ?? opts.audit.config,
        ...(opts.pr.remote ? { remote: opts.pr.remote } : {}),
        ...(opts.pr.deps ? { deps: opts.pr.deps } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      }
    : null;

  // --- Morning Report: rewritten after every finding and at the end; a failure is logged, never thrown ---
  let report: OmegaReport | null = null;
  let reportError: string | null = null;
  const writeMorningReport = (): void => {
    if (!opts.report) return;
    try {
      const r = deps.report({
        stateDir: opts.stateDir,
        runsDir,
        runId: opts.report.runId ?? newRunId,
        reportsDir: opts.report.reportsDir,
        now: () => deps.now(),
        ...(opts.report.root ? { root: opts.report.root } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      });
      report = { markdown_path: r.markdownPath, json_path: r.jsonPath, headline: reportHeadline(r.report) };
      reportError = null;
    } catch (err) {
      report = null;
      reportError = message(err);
      note("-", "report error", `Morning Report not written: ${reportError}`);
    }
  };

  // A PR step that throws leaves the finding at "auditing"; the error goes in last_error so the report shows it.
  const recordPrError = (id: string, error: string): void => {
    try {
      const s = readFindingState(opts.stateDir, id);
      if (s && s.status === "auditing") writeJsonAtomic(statePath(opts.stateDir, id), { ...s, last_error: error, updated_at: deps.now().toISOString() });
    } catch {
      // The run log already has the error.
    }
  };

  // --- intake: validate every FindingRecord; one bad or repeated entry never blocks the rest ---
  const ordered: OmegaFindingOutcome[] = [];
  const byKey = new Map<string, OmegaFindingOutcome>();
  const queue: FindingRecord[] = [];
  const blank = (finding_id: string, disposition: OmegaDisposition, error: string | null): OmegaFindingOutcome => ({
    finding_id,
    disposition,
    status: null,
    routes: [],
    remediation: null,
    audit: null,
    pr: null,
    error,
  });
  for (const raw of rawFindings) {
    let finding: FindingRecord;
    try {
      finding = parseFindingRecord(raw);
      // The handoff limits keys to [A-Za-z0-9._-]; parseFindingRecord only checks "non-empty", and the state
      // files use a lossy stem of the key, so two odd keys could share one checkpoint. Refuse them here.
      if (!isSafeId(finding.key)) throw new ContractError("key", "may contain only letters, digits, '.', '_' and '-' (and no '..')");
    } catch (err) {
      const id = typeof (raw as { key?: unknown } | null)?.key === "string" ? (raw as { key: string }).key : "unknown";
      ordered.push(blank(id, "invalid", message(err)));
      note(id, "rejected", `not a valid FindingRecord: ${message(err)}`);
      continue;
    }
    if (byKey.has(finding.key)) {
      ordered.push(blank(finding.key, "duplicate", "the same finding key appears twice in this batch"));
      note(finding.key, "skipped", "duplicate key in this batch");
      continue;
    }
    const outcome = blank(finding.key, "failed", null);
    byKey.set(finding.key, outcome);
    ordered.push(outcome);
    queue.push(finding);
    note(finding.key, "queued", `${finding.rule} ${finding.severity} in ${finding.file}`);
  }

  const savedState = (id: string): FindingState | null => {
    try {
      return readFindingState(opts.stateDir, id);
    } catch {
      return null;
    }
  };

  const deferred = new Set<OmegaFindingOutcome>();
  // --- one pass over one finding; never throws ---
  const processOne = async (finding: FindingRecord): Promise<void> => {
    const out = byKey.get(finding.key) as OmegaFindingOutcome;
    if (opts.shouldStop?.()) {
      if (!out.routes.length) deferred.add(out);
      return;
    }
    try {
      const state = readFindingState(opts.stateDir, finding.key);
      const route = chooseRoute(state, readSavedCheckpoint(opts.stateDir, finding.key) !== null);
      out.routes.push(route);
      note(finding.key, "route", `${route}${state ? ` (saved status ${state.status}, ${state.attempts} failed attempts)` : ""}`);

      if (route === "terminal") {
        out.status = (state as FindingState).status;
        out.error = null;
        out.disposition = dispositionOf(out);
        return;
      }

      const rem =
        route === "resume"
          ? await deps.resume(finding.key, { ...remediationOpts(true), finding })
          : await deps.run(finding, remediationOpts(false));
      out.remediation = rem;
      out.audit = null;
      out.status = rem.status;
      out.error = rem.error;

      if (rem.status === "auditing") {
        if (opts.shouldStop?.()) {
          deferred.add(out);
          return;
        }
        // The Auditor must see the run id the state was saved under, or its saved decision would not match.
        const runId = savedState(finding.key)?.run_id ?? newRunId;
        note(finding.key, "to auditor", `branch ${rem.branch ?? "none"} commit ${rem.commit ?? "none"}`);
        const audit = await deps.audit(auditInputFrom(runId, finding, rem, rem.attempts), auditOpts);
        out.audit = audit;
        out.status = audit.state.status;
        out.error = audit.decision.verdict === "pass" ? null : audit.result.reason;

        if (prOpts && audit.decision.verdict === "pass" && audit.state.status === "auditing" && !opts.shouldStop?.()) {
          note(finding.key, "to pr", `branch ${audit.decision.branch ?? "none"} commit ${audit.decision.commit ?? "none"}`);
          try {
            const pr = await deps.pr({ run_id: runId, finding, handoff: rem, decision: audit.decision }, prOpts);
            out.pr = pr;
            out.status = pr.state.status;
            out.error = pr.delivery === "blocked" ? pr.result.reason : null;
          } catch (err) {
            out.pr = null;
            out.error = `pr step error: ${message(err)}`;
            note(finding.key, "pr error", `${out.error}; finding stays auditing and the next run tries the PR step again`);
            recordPrError(finding.key, out.error);
          }
        }
      }
      out.disposition = dispositionOf(out);
    } catch (err) {
      out.error = `coordinator error: ${message(err)}`;
      out.status = savedState(finding.key)?.status ?? out.status;
      out.disposition = "failed";
      note(finding.key, "error", `${out.error}; saved state kept for the next run`);
    }
    note(finding.key, "pass done", `${out.disposition}${out.status ? ` (status ${out.status})` : ""}${out.error ? `: ${out.error}` : ""}`);
    writeMorningReport();
  };

  // --- rounds: a discarded finding with attempts left goes to the back and gets another pass ---
  let pending = queue;
  for (let round = 1; round <= MAX_ATTEMPTS && pending.length > 0; round++) {
    await pool(pending, concurrency, processOne);
    if (opts.shouldStop?.()) break;
    pending = pending.filter((f) => {
      const s = savedState(f.key);
      return s !== null && isRetryable(s);
    });
  }

  // Only completed passes belong in the summary; queued work and interrupted handoffs resume later.
  const outcomes = ordered.filter((o) => !deferred.has(o));
  const counts = emptyCounts();
  for (const o of outcomes) counts[o.disposition]++;
  note("-", "done", OMEGA_DISPOSITIONS.map((d) => `${d} ${counts[d]}`).join(", "));
  writeMorningReport();
  return { run_id: newRunId, outcomes, counts, report, report_error: reportError };
}
