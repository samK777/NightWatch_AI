/**
 * Remediation (Ujjwal's part, E2-E6 end to end): one Omega workflow per finding,
 *
 *   input -> validate -> fix -> test -> guard -> final
 *
 * built like cookbook recipe 39 (crash-safe workflow): every step is a tool step that runs in its own
 * superstep, and the runner's `workflow.checkpointed` events are written through to
 * <stateDir>/<finding>.checkpoint.json (temp file + fsync + rename) before the next step starts. After
 * a crash, `resumeRemediation` reads that file and calls `runner.resume`: finished steps do not run
 * again, the step that was in flight does (the Fixer always starts from a CLEAN branch).
 *
 * Steps and the status a finding has while each runs ("step k of 4" in the run log):
 *   1 validate  validating  static Validator (src/validator.ts)
 *   2 fix       fixing      Tirion headless on fix/<id> (src/fixer.ts)
 *   3 test      testing     BASE vs BRANCH in the Docker sandbox (src/sandbox.ts, src/regression.ts)
 *   4 guard     auditing    diff guard rails on the branch (src/guardrails.ts)
 * The final output is the handoff to the Auditor: {finding_id, status, branch, commit, regression,
 * guard, results}. A step whose outcome is not "go on" (low_risk_skip, needs_human, a failed fix, a
 * regression FAIL, a guard reject) stops the later steps, which pass its output through untouched.
 * A failed fix, test or guard discards the branch; the MAX_ATTEMPTS-th failure needs a human (C7).
 *
 * Nothing here throws out of runRemediation/resumeRemediation (D11): a dependency that throws is a
 * failed step, and anything else comes back as a result with `error` set.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import type {
  AgentWorkflow,
  AgentWorkflowCheckpoint,
  AgentWorkflowRunOutput,
  AgentWorkflowStreamEvent,
  JsonObject,
  JsonValue,
  ToolDefinition,
} from "@future-agi/omega-core";
import type { AgentName, FindingRecord, FindingState, FindingStatus, Outcome, ResultRecord } from "./contracts.ts";
import { MAX_ATTEMPTS, newFindingState, parseFindingRecord, parseResultRecord } from "./contracts.ts";
import { DOCKERFILE, checkDockerfileCommit } from "./dockerfile.ts";
import type { FixerConfig, FixResult } from "./fixer.ts";
import { discardBranch, runFixer } from "./fixer.ts";
import { checkDiff, collectDiff } from "./guardrails.ts";
import { compareRuns, summarize } from "./regression.ts";
import { RunLog } from "./runlog.ts";
import type { SandboxConfig } from "./sandbox.ts";
import { resolveAllowedDir, resolveInside, safeStem } from "./paths.ts";
import { runTestsInBuiltImage, runTestsInSandbox } from "./sandbox.ts";
import type { ValidatorConfig } from "./validator.ts";
import { runValidator } from "./validator.ts";

export const REMEDIATION_WORKFLOW_ID = "remediation";

interface StepSpec {
  readonly id: "validate" | "fix" | "test" | "guard";
  readonly tool: string;
  readonly status: FindingStatus;
  readonly agent: AgentName;
}

/** The four working steps, in order; step k is STEPS[k - 1]. */
export const STEPS: readonly StepSpec[] = [
  { id: "validate", tool: "remediation_validate", status: "validating", agent: "validator" },
  { id: "fix", tool: "remediation_fix", status: "fixing", agent: "fixer(tirion)" },
  { id: "test", tool: "remediation_test", status: "testing", agent: "sandbox" },
  { id: "guard", tool: "remediation_guard", status: "auditing", agent: "system" },
];
const N = STEPS.length;
const stepLabel = (k: number): string => `${k} of ${N}`;

export interface RegressionReport {
  verdict: "PASS" | "FAIL";
  reasons: string[];
  /** One line for the log and the PR body. */
  summary: string;
}

export interface GuardReport {
  ok: boolean;
  violations: string[];
}

export interface StepContext {
  runId: string;
  /** "k of 4". */
  step: string;
  /** Failed attempts on this finding before this run. */
  attempts: number;
  /** Why the last attempt failed; set on a retry only. */
  previousFailure?: string;
  now: () => Date;
}

export interface FixedBranch {
  branch: string;
  worktree: string | null;
  commit: string | null;
}

/** The side-effecting parts of the workflow; tests pass stand-ins, the defaults call the real modules. */
export interface RemediationDeps {
  validate(finding: FindingRecord, ctx: StepContext): ResultRecord | Promise<ResultRecord>;
  fix(finding: FindingRecord, ctx: StepContext): FixResult | Promise<FixResult>;
  regress(finding: FindingRecord, fixed: FixedBranch, ctx: StepContext): RegressionReport | Promise<RegressionReport>;
  guard(finding: FindingRecord, fixed: FixedBranch, ctx: StepContext): GuardReport | Promise<GuardReport>;
  /** Removes a failed fix branch and its worktree. */
  discard(fixed: FixedBranch): void | Promise<void>;
  now(): Date;
}

export interface RemediationOptions {
  /** Where <finding>.checkpoint.json and <finding>.state.json are kept. */
  stateDir: string;
  /** Run-log folder; default "runs". */
  runsDir?: string;
  /** The night-shift run id; resume defaults to the one saved in the checkpoint. */
  runId?: string;
  /** Failed attempts so far; default the saved state's count, else 0. */
  attempts?: number;
  /** Target clone, worktree root, base ref and Tirion settings, used by the default deps. */
  fixer?: FixerConfig;
  validator?: ValidatorConfig;
  sandbox?: SandboxConfig;
  deps?: Partial<RemediationDeps>;
  /** Environment used for redaction in the run log; default process.env. */
  env?: NodeJS.ProcessEnv;
  /** resumeRemediation only: the finding to start fresh with when nothing was saved. */
  finding?: FindingRecord;
}

/** The workflow's output: the handoff to the Auditor. */
export interface RemediationHandoff {
  finding_id: string;
  status: FindingStatus;
  branch: string | null;
  commit: string | null;
  regression: RegressionReport | null;
  guard: GuardReport | null;
  results: ResultRecord[];
}

export interface RemediationResult extends RemediationHandoff {
  /** Set when a dependency threw or the run itself failed; null when every step ran cleanly. */
  error: string | null;
  attempts: number;
  restarts: number;
  workflowRunId: string | null;
}

/** What each tool step returns as its `content`: the handoff so far and what the next step needs. */
interface StepContent {
  handoff: RemediationHandoff;
  carry: {
    run_id: string;
    finding: FindingRecord;
    attempts: number;
    worktree: string | null;
    /** True once a step's outcome means the later steps must not do any work. */
    stop: boolean;
    error: string | null;
    /** This step's ResultRecord; null when the step passed its input through. */
    last: ResultRecord | null;
  };
}

interface RunInput {
  run_id: string;
  finding: FindingRecord;
  attempts: number;
}

export interface SavedCheckpoint {
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const toJson = <T>(value: T): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;

// ---------------------------------------------------------------------------------------------
// Files: atomic JSON writes for the checkpoint and the FindingState mirror.

/**
 * <stateDir>/<stem><suffix>: the finding id is reduced to a safe stem, stateDir must be under the working
 * directory or the temp folder, and the result must stay inside stateDir.
 */
function stateFile(stateDir: string, findingId: string, suffix: string): string {
  return resolveInside(resolveAllowedDir(stateDir), `${safeStem(String(findingId), "finding")}${suffix}`);
}

export function checkpointPath(stateDir: string, findingId: string): string {
  return stateFile(stateDir, findingId, ".checkpoint.json");
}

export function statePath(stateDir: string, findingId: string): string {
  return stateFile(stateDir, findingId, ".state.json");
}

/** Writes JSON to path.tmp, fsyncs it and renames it over path, so a kill mid-write leaves the old file whole. */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  try {
    const dir = openSync(dirname(path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch {
    // Directory fsync is best effort; not every platform allows it.
  }
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** The saved checkpoint for a finding, or null when there is none (or it cannot be read). */
export function readSavedCheckpoint(stateDir: string, findingId: string): SavedCheckpoint | null {
  const v = readJson(checkpointPath(stateDir, findingId)) as Partial<SavedCheckpoint> | null;
  if (!v || typeof v.workflowRunId !== "string" || !v.checkpoint || typeof v.checkpoint !== "object") return null;
  return v as SavedCheckpoint;
}

/** The saved FindingState mirror for a finding, or null. */
export function readFindingState(stateDir: string, findingId: string): FindingState | null {
  const v = readJson(statePath(stateDir, findingId)) as FindingState | null;
  return v && typeof v === "object" && typeof v.finding_id === "string" ? v : null;
}

// ---------------------------------------------------------------------------------------------
// The workflow.

/** The remediation graph. Its step ids are stable, so a saved checkpoint always resumes on it. */
export function remediationWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: REMEDIATION_WORKFLOW_ID,
    name: "Remediation",
    description: "validate -> fix -> test -> guard for one finding; the output is the handoff to the Auditor",
    steps: [
      inputStep(),
      toolStep("validate", "remediation_validate", { arguments: { start: "{{input}}" } }),
      toolStep("fix", "remediation_fix", { arguments: { prev: "{{nodes.validate.content}}" } }),
      toolStep("test", "remediation_test", { arguments: { prev: "{{nodes.fix.content}}" } }),
      toolStep("guard", "remediation_guard", { arguments: { prev: "{{nodes.test.content}}" } }),
      outputStep("final", { inputFrom: "nodes.guard.content.handoff" }),
    ],
  }).workflow;
}

/** "k of 4" for the first working step a checkpoint has not finished. */
export function resumeStep(checkpoint: AgentWorkflowCheckpoint): number {
  const done = new Set(checkpoint.completedNodeIds);
  const i = STEPS.findIndex((s) => !done.has(s.id));
  return i < 0 ? N : i + 1;
}

const failStatus = (attempts: number): FindingStatus => (attempts + 1 >= MAX_ATTEMPTS ? "needs_human" : "discarded");

interface Ctx {
  runId: string;
  findingId: string;
  stateDir: string;
  deps: RemediationDeps;
  log: RunLog;
  restarts: number;
}

function defaultDeps(opts: RemediationOptions, runId: string): RemediationDeps {
  const fixer = (): FixerConfig => {
    if (!opts.fixer) throw new Error("no target repo configured (options.fixer)");
    return opts.fixer;
  };
  const checkFix = (finding: FindingRecord, fixed: FixedBranch): GuardReport => {
    const cfg = fixer();
    const head = fixed.commit ?? fixed.branch;
    const { violations } = checkDiff(collectDiff(cfg.repoDir, cfg.baseRef, head), { flaggedFile: finding.file });
    if (violations.length === 0 && finding.file === DOCKERFILE) violations.push(...checkDockerfileCommit(cfg.repoDir, cfg.baseRef, head, finding));
    return { ok: violations.length === 0, violations };
  };
  return {
    validate: (finding, ctx) => runValidator(fixer().repoDir, finding, ctx, opts.validator),
    fix: (finding, ctx) => runFixer(finding, fixer(), ctx),
    regress: async (finding, fixed) => {
      const cfg = fixer();
      if (!opts.sandbox) throw new Error("no sandbox configured (options.sandbox)");
      const builds = finding.file === DOCKERFILE;
      if (builds) {
        // A build runs the commands in the edited file with network access, so the guard rails come first here.
        const { violations } = checkFix(finding, fixed);
        if (violations.length > 0) {
          const reasons = violations.map((v) => `not built, guard rails rejected the diff: ${v}`);
          return { verdict: "FAIL", reasons, summary: `FAIL: ${reasons[0]}` };
        }
      }
      const runTests = builds ? runTestsInBuiltImage : runTestsInSandbox;
      const base = await runTests(cfg.repoDir, cfg.baseRef, opts.sandbox);
      const branch = await runTests(cfg.repoDir, fixed.commit ?? fixed.branch, opts.sandbox);
      const v = compareRuns(base, branch);
      return { verdict: v.verdict, reasons: v.reasons, summary: `${summarize(base, branch, v)}${builds ? " (each in an image built from its own Dockerfile)" : ""}` };
    },
    guard: checkFix,
    discard: (fixed) => {
      const cfg = fixer();
      discardBranch(cfg, fixed.branch, fixed.worktree ?? join(cfg.worktreeRoot, fixed.branch.replace("/", "-")), runId);
    },
    now: () => new Date(),
  };
}

function safeLog(ctx: Ctx, ...args: Parameters<RunLog["write"]>): void {
  try {
    ctx.log.write(...args);
  } catch (err) {
    process.stderr.write(`run log write failed: ${message(err)}\n`);
  }
}

function updateState(ctx: Ctx, change: Partial<FindingState>): void {
  const now = ctx.deps.now().toISOString();
  const prev = readFindingState(ctx.stateDir, ctx.findingId) ?? newFindingState(ctx.runId, ctx.findingId, ctx.deps.now());
  writeJsonAtomic(statePath(ctx.stateDir, ctx.findingId), { ...prev, ...change, updated_at: now });
}

function record(
  ctx: Ctx,
  carry: StepContent["carry"],
  k: number,
  t0: number,
  outcome: Outcome,
  next: FindingStatus,
  reason: string,
  evidence: string[],
): ResultRecord {
  const end = ctx.deps.now();
  return {
    ts: end.toISOString(),
    run_id: carry.run_id,
    finding_id: carry.finding.key,
    agent: STEPS[k - 1].agent,
    step: stepLabel(k),
    outcome,
    next_status: next,
    reason,
    evidence,
    tokens_in: 0,
    tokens_out: 0,
    cost: 0,
    duration_ms: Math.max(0, end.getTime() - t0),
  };
}

/** Runs one step's body unless an earlier step stopped the finding; logs the start and moves the status. */
async function step(
  ctx: Ctx,
  k: number,
  prev: StepContent,
  body: (c: StepContext, t0: number) => Promise<StepContent>,
): Promise<JsonObject> {
  if (prev.carry.stop) return toJson<StepContent>({ ...prev, carry: { ...prev.carry, last: null } });
  const s = STEPS[k - 1];
  updateState(ctx, { status: s.status, run_id: ctx.runId });
  safeLog(ctx, { agent: s.agent, finding_id: ctx.findingId, step: stepLabel(k), action: `start ${s.id}`, result: `status ${s.status}` });
  const now = () => ctx.deps.now();
  const t0 = now().getTime();
  const lastError = prev.carry.attempts > 0 ? readFindingState(ctx.stateDir, ctx.findingId)?.last_error : null;
  const c: StepContext = { runId: prev.carry.run_id, step: stepLabel(k), attempts: prev.carry.attempts, now, ...(lastError ? { previousFailure: lastError } : {}) };
  return toJson(await body(c, t0));
}

/** Discards a failed branch; a cleanup error is added to the evidence, never thrown. */
async function discardQuietly(ctx: Ctx, fixed: FixedBranch, evidence: string[]): Promise<void> {
  try {
    await ctx.deps.discard(fixed);
    evidence.push(`branch ${fixed.branch} discarded`);
  } catch (err) {
    evidence.push(`cleanup failed: ${message(err)}`);
  }
}

function failed(prev: StepContent, rec: ResultRecord, error: string | null, extra: Partial<RemediationHandoff> = {}): StepContent {
  return {
    handoff: { ...prev.handoff, ...extra, status: rec.next_status, branch: null, commit: null, results: [...prev.handoff.results, rec] },
    carry: { ...prev.carry, attempts: prev.carry.attempts + 1, worktree: null, stop: true, error: prev.carry.error ?? error, last: rec },
  };
}

function remediationTools(ctx: Ctx): ToolDefinition[] {
  const schema = (key: string): JsonObject => ({ type: "object", properties: { [key]: { type: "object" } }, required: [key] });

  const validate = tool({
    name: "remediation_validate",
    description: "Step 1 of 4: the static Validator decides whether the finding is real and reachable.",
    inputSchema: schema("start"),
    execute: async (args: JsonObject) => {
      const input = args.start as unknown as RunInput;
      const finding = parseFindingRecord(input.finding);
      const prev: StepContent = {
        handoff: { finding_id: finding.key, status: "queued", branch: null, commit: null, regression: null, guard: null, results: [] },
        carry: { run_id: input.run_id, finding, attempts: input.attempts, worktree: null, stop: false, error: null, last: null },
      };
      return step(ctx, 1, prev, async (c, t0) => {
        let rec: ResultRecord;
        let error: string | null = null;
        try {
          rec = parseResultRecord(await ctx.deps.validate(finding, c));
        } catch (err) {
          error = `validator threw: ${message(err)}`;
          rec = record(ctx, prev.carry, 1, t0, "needs_human", "needs_human", error, []);
        }
        const status = rec.next_status;
        return {
          handoff: { ...prev.handoff, status, results: [rec] },
          carry: { ...prev.carry, stop: status !== "fixing", error, last: rec },
        };
      });
    },
  });

  const fix = tool({
    name: "remediation_fix",
    description: "Step 2 of 4: Tirion headless fixes the finding on a clean fix/<id> branch.",
    inputSchema: schema("prev"),
    execute: async (args: JsonObject) => {
      const prev = args.prev as unknown as StepContent;
      return step(ctx, 2, prev, async (c, t0) => {
        let r: FixResult;
        let error: string | null = null;
        try {
          r = await ctx.deps.fix(prev.carry.finding, c);
          r = { ...r, result: parseResultRecord(r.result) };
        } catch (err) {
          error = `fixer threw: ${message(err)}`;
          const rec = record(ctx, prev.carry, 2, t0, "fail", failStatus(c.attempts), error, []);
          r = { result: rec, branch: null, worktree: null, commit: null, tirion: null };
        }
        if (r.result.outcome !== "ok" || !r.branch) {
          const next = failStatus(c.attempts);
          const reason = r.result.outcome === "ok" ? `fixer reported ok without a branch: ${r.result.reason}` : r.result.reason;
          return failed(prev, { ...r.result, outcome: "fail", next_status: next, reason }, error);
        }
        const rec: ResultRecord = { ...r.result, next_status: "testing" };
        return {
          handoff: { ...prev.handoff, status: "testing", branch: r.branch, commit: r.commit, results: [...prev.handoff.results, rec] },
          carry: { ...prev.carry, worktree: r.worktree, last: rec },
        };
      });
    },
  });

  const fixedOf = (prev: StepContent): FixedBranch => ({
    branch: prev.handoff.branch as string,
    worktree: prev.carry.worktree,
    commit: prev.handoff.commit,
  });

  const test = tool({
    name: "remediation_test",
    description: "Step 3 of 4: the repo's tests run on BASE and on BRANCH in the sandbox; a new failure is a FAIL.",
    inputSchema: schema("prev"),
    execute: async (args: JsonObject) => {
      const prev = args.prev as unknown as StepContent;
      return step(ctx, 3, prev, async (c, t0) => {
        const fixed = fixedOf(prev);
        let report: RegressionReport;
        let error: string | null = null;
        try {
          report = await ctx.deps.regress(prev.carry.finding, fixed, c);
        } catch (err) {
          error = `sandbox threw: ${message(err)}`;
          report = { verdict: "FAIL", reasons: [error], summary: `FAIL: ${error}` };
        }
        const regression: RegressionReport = { verdict: report.verdict, reasons: [...report.reasons], summary: report.summary };
        if (regression.verdict !== "PASS") {
          const evidence = [...regression.reasons];
          await discardQuietly(ctx, fixed, evidence);
          const reason = `regression FAIL: ${regression.reasons[0] ?? regression.summary}`;
          return failed(prev, record(ctx, prev.carry, 3, t0, "fail", failStatus(c.attempts), reason, evidence), error, { regression });
        }
        const rec = record(ctx, prev.carry, 3, t0, "ok", "auditing", regression.summary, [`BASE vs BRANCH ${fixed.branch}`]);
        return {
          handoff: { ...prev.handoff, status: "auditing", regression, results: [...prev.handoff.results, rec] },
          carry: { ...prev.carry, last: rec },
        };
      });
    },
  });

  const guard = tool({
    name: "remediation_guard",
    description: "Step 4 of 4: the branch diff is checked against the guard rails before the Auditor sees it.",
    inputSchema: schema("prev"),
    execute: async (args: JsonObject) => {
      const prev = args.prev as unknown as StepContent;
      return step(ctx, 4, prev, async (c, t0) => {
        const fixed = fixedOf(prev);
        let report: GuardReport;
        let error: string | null = null;
        try {
          report = await ctx.deps.guard(prev.carry.finding, fixed, c);
        } catch (err) {
          error = `guard rails threw: ${message(err)}`;
          report = { ok: false, violations: [error] };
        }
        const g: GuardReport = { ok: report.ok, violations: [...report.violations] };
        if (!g.ok) {
          const evidence = [...g.violations];
          await discardQuietly(ctx, fixed, evidence);
          const reason = `guard rails rejected the diff: ${g.violations[0] ?? "no reason given"}`;
          return failed(prev, record(ctx, prev.carry, 4, t0, "fail", failStatus(c.attempts), reason, evidence), error, { guard: g });
        }
        const rec = record(ctx, prev.carry, 4, t0, "ok", "auditing", "diff passes the guard rails; handed to the Auditor", [
          `branch ${fixed.branch} at ${(fixed.commit ?? "").slice(0, 12)}`,
        ]);
        return {
          handoff: { ...prev.handoff, status: "auditing", guard: g, results: [...prev.handoff.results, rec] },
          carry: { ...prev.carry, last: rec },
        };
      });
    },
  });

  return [validate, fix, test, guard] as unknown as ToolDefinition[];
}

/**
 * Recipe-39 saver: each of this run's checkpoints is written through before the next step starts, and
 * every handoff and checkpoint goes to the run log. A checkpoint write that fails throws, which fails
 * the run at that checkpoint rather than running on without a resume point.
 */
function saver(ctx: Ctx): (event: AgentWorkflowStreamEvent) => void {
  return (event) => {
    if (event.path && event.path.length > 0) return;
    if (event.kind === "workflow.checkpointed" && event.checkpoint) {
      const cp = event.checkpoint;
      writeJsonAtomic(checkpointPath(ctx.stateDir, ctx.findingId), { workflowRunId: event.workflowRunId, checkpoint: cp });
      safeLog(ctx, {
        agent: "system",
        finding_id: ctx.findingId,
        step: stepLabel(resumeStep(cp)),
        action: "checkpoint",
        result: `${cp.phase} at superstep ${cp.superstep}; done [${cp.completedNodeIds.join(", ")}]; next [${cp.nextNodeIds.join(", ")}]`,
      });
      return;
    }
    if (event.kind !== "workflow.step.finished" || !event.step) return;
    const k = STEPS.findIndex((s) => s.id === event.step?.nodeId) + 1;
    if (k === 0) return;
    const content = ((event.step.output ?? {}) as JsonObject).content as unknown as StepContent | undefined;
    if (!content?.carry) return;
    const { handoff, carry } = content;
    updateState(ctx, {
      status: handoff.status,
      branch: handoff.branch,
      attempts: carry.attempts,
      // Also for skips and needs_human, so the Morning Report can say why.
      ...(carry.last && carry.last.outcome !== "ok" ? { last_error: carry.last.reason } : {}),
    });
    const rec = carry.last;
    if (!rec) {
      safeLog(ctx, { agent: STEPS[k - 1].agent, finding_id: ctx.findingId, step: stepLabel(k), action: `pass ${STEPS[k - 1].id}`, result: `status ${handoff.status}; nothing to do` });
      return;
    }
    safeLog(ctx, {
      agent: rec.agent,
      finding_id: ctx.findingId,
      step: rec.step,
      action: `handoff ${STEPS[k - 1].id}`,
      result: `${rec.outcome} -> ${rec.next_status}: ${rec.reason}`,
      tokens_in: rec.tokens_in,
      tokens_out: rec.tokens_out,
      cost: rec.cost,
      duration_ms: rec.duration_ms,
    });
  };
}

function buildRunner(ctx: Ctx): AgentWorkflowRunner {
  const tools = new ToolRegistry();
  for (const definition of remediationTools(ctx)) tools.register(definition);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  // journal: false on purpose: without a tool journal a resume re-runs the step that was in flight,
  // which is what we want (the Fixer starts again on a clean branch). A process-wide journal would
  // instead refuse to re-run a started, non-idempotent tool such as the Fixer.
  return new AgentWorkflowRunner({ runtime, agents: [], journal: false, onEvent: saver(ctx) });
}

// ---------------------------------------------------------------------------------------------
// Entry points.

function emptyResult(findingId: string, state: FindingState | null, error: string): RemediationResult {
  return {
    finding_id: findingId,
    status: state?.status ?? "queued",
    branch: state?.branch ?? null,
    commit: null,
    regression: null,
    guard: null,
    results: [],
    error,
    attempts: state?.attempts ?? 0,
    restarts: state?.restarts ?? 0,
    workflowRunId: null,
  };
}

function finish(ctx: Ctx, out: AgentWorkflowRunOutput): RemediationResult {
  const state = readFindingState(ctx.stateDir, ctx.findingId);
  const guardStep = [...out.steps].reverse().find((s) => s.nodeId === "guard" && s.status === "succeeded");
  const content = ((guardStep?.output ?? {}) as JsonObject).content as unknown as StepContent | undefined;
  if (out.status !== "succeeded" || !content?.handoff) {
    const failedStep = [...out.steps].reverse().find((s) => s.status === "failed");
    const error = `workflow ${out.status}: ${failedStep?.error ?? out.statusReason ?? "no output"}`;
    safeLog(ctx, {
      agent: "system",
      finding_id: ctx.findingId,
      step: stepLabel(Math.max(1, STEPS.findIndex((s) => s.id === failedStep?.nodeId) + 1)),
      action: "run failed",
      result: `${error}; the saved checkpoint is kept for a resume`,
    });
    return { ...emptyResult(ctx.findingId, state, error), restarts: ctx.restarts, workflowRunId: out.id };
  }
  const handoff = out.output as unknown as RemediationHandoff;
  safeLog(ctx, {
    agent: "system",
    finding_id: ctx.findingId,
    step: stepLabel(N),
    action: "done",
    result: `status ${handoff.status}${handoff.branch ? ` on ${handoff.branch}` : ""}${content.carry.error ? `; error: ${content.carry.error}` : ""}`,
  });
  return {
    ...handoff,
    error: content.carry.error,
    attempts: content.carry.attempts,
    restarts: ctx.restarts,
    workflowRunId: out.id,
  };
}

function contextFor(opts: RemediationOptions, runId: string, findingId: string, restarts: number): Ctx {
  const deps: RemediationDeps = { ...defaultDeps(opts, runId), ...opts.deps };
  const log = new RunLog({ dir: opts.runsDir ?? "runs", runId, now: () => deps.now(), env: opts.env });
  return { runId, findingId, stateDir: opts.stateDir, deps, log, restarts };
}

function reportCrash(ctx: Ctx | null, findingId: string, stateDir: string, err: unknown): RemediationResult {
  const error = `remediation error: ${message(err)}`;
  if (ctx) safeLog(ctx, { agent: "system", finding_id: findingId, step: stepLabel(1), action: "error", result: error });
  let state: FindingState | null = null;
  try {
    state = readFindingState(stateDir, findingId);
  } catch {
    state = null;
  }
  return emptyResult(findingId, state, error);
}

/** Runs the workflow for one finding from the start. Never throws. */
export async function runRemediation(finding: FindingRecord, opts: RemediationOptions): Promise<RemediationResult> {
  const findingId = typeof finding?.key === "string" ? finding.key : "unknown";
  let ctx: Ctx | null = null;
  try {
    const parsed = parseFindingRecord(finding);
    const runId = opts.runId ?? `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const before = readFindingState(opts.stateDir, findingId);
    const attempts = opts.attempts ?? before?.attempts ?? 0;
    const restarts = before && before.run_id === runId ? before.restarts : 0;
    ctx = contextFor({ ...opts }, runId, findingId, restarts);
    rmSync(checkpointPath(opts.stateDir, findingId), { force: true });
    const state = before && before.run_id === runId ? before : newFindingState(runId, findingId, ctx.deps.now());
    writeJsonAtomic(statePath(opts.stateDir, findingId), { ...state, status: "queued", attempts, restarts, branch: null, last_error: before?.last_error ?? null, updated_at: ctx.deps.now().toISOString() });
    safeLog(ctx, { agent: "system", finding_id: findingId, step: stepLabel(1), action: "start", result: `remediation run, attempt ${attempts + 1} of ${MAX_ATTEMPTS}` });
    const input: RunInput = { run_id: runId, finding: parsed, attempts };
    const out = await buildRunner(ctx).run(remediationWorkflow(), { input: toJson(input) as JsonValue });
    return finish(ctx, out);
  } catch (err) {
    return reportCrash(ctx, findingId, opts.stateDir, err);
  }
}

/**
 * Continues a finding's run from its saved checkpoint after a crash: bumps and saves the restart
 * count, logs "picked up again from step k of 4" and calls runner.resume. With nothing saved it starts
 * fresh from options.finding. Never throws.
 */
export async function resumeRemediation(findingId: string, opts: RemediationOptions): Promise<RemediationResult> {
  let ctx: Ctx | null = null;
  try {
    const saved = readSavedCheckpoint(opts.stateDir, findingId);
    if (!saved) {
      if (!opts.finding) return emptyResult(findingId, readFindingState(opts.stateDir, findingId), "nothing saved to resume and no finding to start from");
      return await runRemediation(opts.finding, opts);
    }
    const { checkpoint } = saved;
    const input = (checkpoint.state as JsonObject).input as unknown as RunInput;
    parseFindingRecord(input.finding);
    const runId = opts.runId ?? input.run_id;
    const before = readFindingState(opts.stateDir, findingId);
    const restarts = (before?.restarts ?? 0) + 1;
    ctx = contextFor(opts, runId, findingId, restarts);
    const base = before ?? newFindingState(input.run_id, findingId, ctx.deps.now());
    writeJsonAtomic(statePath(opts.stateDir, findingId), { ...base, restarts, updated_at: ctx.deps.now().toISOString() });
    const k = resumeStep(checkpoint);
    const line = `picked up again from step ${stepLabel(k)}`;
    safeLog(ctx, { agent: "system", finding_id: findingId, step: stepLabel(k), action: "resume", result: `${line} (restart ${restarts}, checkpoint ${checkpoint.phase} at superstep ${checkpoint.superstep})` }, line);
    const out = await buildRunner(ctx).resume(remediationWorkflow(), { input: input as unknown as JsonValue }, { checkpoint });
    return finish(ctx, out);
  } catch (err) {
    return reportCrash(ctx, findingId, opts.stateDir, err);
  }
}
