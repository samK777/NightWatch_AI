/**
 * Fixer (E6): Tirion headless, run as an Omega worker (cookbook recipe 52).
 *
 *  1. A CLEAN branch fix/<finding-id> is made from the base ref in its own git worktree; a partial
 *     branch or worktree from an earlier, interrupted attempt is deleted first.
 *  2. `tirion --prompt -` runs there through Omega's CommandSubagentRunner in a LocalSandbox with
 *     inheritEnv: false, so only PATH, HOME, the temp variables and the named `secretEnv` reach it.
 *     The task goes in on stdin; `--format result-json` gives the answer, outcome and usage.
 *  3. The crew, not Tirion, commits the change (one line, no trailers) so every git call goes through
 *     the guard rails. Tirion is told not to run git.
 *
 * Flags come from https://www.tirioncode.com/docs/automation/ and `tirion --help` (see docs/integrations.md).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";
import type { SubagentRunResult } from "@future-agi/omega-core";
import type { FindingRecord, FindingStatus, ResultRecord } from "./contracts.ts";
import { MAX_ATTEMPTS, fixBranchName } from "./contracts.ts";
import { checkGitCommand } from "./guardrails.ts";
import { gitBin, resolveInside, safeEnv } from "./paths.ts";

export interface FixerConfig {
  /** Local clone of the TARGET repo; only its worktrees are written. */
  repoDir: string;
  /** Where fix worktrees live, outside repoDir. */
  worktreeRoot: string;
  /** Base ref the fix branch starts from, e.g. "origin/main" after a fetch. */
  baseRef: string;
  /** Tirion binary; tests point this at a stand-in. */
  tirionBin?: string;
  /** Extra args before the crew's own, e.g. ["--model", "..."] from config. */
  tirionArgs?: string[];
  timeoutMs: number;
  /** Host variables Tirion may see, such as the model provider key named in its settings. */
  secretEnv?: string[];
  /** Retries after a "provider connection lost" exit (75), which the docs say is safe to rerun. */
  transientRetries?: number;
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  runner?: CommandSubagentRunner;
}

export interface TirionOutcome {
  ok: boolean;
  status: string;
  exitCode: number | null;
  finalText: string;
  sessionId: string | null;
  tokensIn: number;
  tokensOut: number;
  /** USD, from usage.turn.estimated_usd_micros. */
  cost: number;
  error: string | null;
}

export interface FixContext {
  runId: string;
  step: string;
  /** Failed attempts so far on this finding; the MAX_ATTEMPTS-th failure goes to a human (C7). */
  attempts: number;
  now?: () => Date;
}

export interface FixResult {
  result: ResultRecord;
  branch: string | null;
  worktree: string | null;
  commit: string | null;
  tirion: TirionOutcome | null;
}

/** Exit code Tirion documents as "provider connection lost; running it again is safe". */
export const TIRION_TRANSIENT_EXIT = 75;

/**
 * Non-secret variables Tirion needs to find its signed-in model login on macOS. Without them a
 * Claude plan session fails with "This Claude plan is unavailable" (seen 2026-12-18).
 */
export const TIRION_LOGIN_ENV = ["USER", "LOGNAME"];

export function buildFixPrompt(f: FindingRecord): string {
  const lines = [
    `Fix one SonarQube ${f.type === "VULNERABILITY" ? "vulnerability" : "security hotspot"} in this repository.`,
    "",
    `Finding: ${f.key}`,
    `Rule: ${f.rule}`,
    `Severity: ${f.severity}`,
    `File: ${f.file}, lines ${f.line_range.start}-${f.line_range.end}`,
    `Message: ${f.message}`,
  ];
  if (f.cwe?.length) lines.push(`CWE: ${f.cwe.join(", ")}`);
  lines.push(
    "",
    "Rules for this change:",
    `- Edit only ${f.file}. Do not create, delete or rename any file.`,
    "- Make the smallest change that removes the finding and keeps behaviour the same for valid input.",
    "- Never edit, add, delete, skip or weaken a test.",
    "- Never add suppression comments (NOSONAR, eslint-disable, @ts-ignore, # noqa, nosec, ...) or change any analysis, lint or CI configuration.",
    "- Never write exploit, payload or proof-of-concept code.",
    "- Do not run git; the crew commits your change.",
    "- Dependencies are not installed in this worktree, so do not run the test suite, import the app, or install packages: a missing package there is expected, not a failure of your change. The crew runs the full test suite in an isolated container, before and after your change, once you finish. A syntax check such as `node --check <file>` is fine.",
    "- If the finding cannot be fixed safely within these rules, change nothing and say why.",
    "",
    "Finish with one line: what you changed and why.",
  );
  return lines.join("\n");
}

export function buildTirionArgs(worktree: string, cfg: Pick<FixerConfig, "tirionArgs" | "timeoutMs">): string[] {
  return [
    ...(cfg.tirionArgs ?? []),
    "--prompt",
    "-",
    "--cd",
    worktree,
    "--mode",
    "build",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--format",
    "result-json",
    "--quiet",
    "--timeout",
    String(Math.max(1, Math.floor(cfg.timeoutMs / 1000))),
  ];
}

type Obj = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Reads Tirion's `--format result-json` object; anything unreadable is a failed outcome, never a throw. */
export function parseTirionResult(stdout: string, exitCode: number | null): TirionOutcome {
  const empty: TirionOutcome = {
    ok: false,
    status: "unparsed",
    exitCode,
    finalText: "",
    sessionId: null,
    tokensIn: 0,
    tokensOut: 0,
    cost: 0,
    error: null,
  };
  const start = stdout.indexOf("{");
  if (start < 0) return { ...empty, error: "tirion printed no result-json" };
  let r: Obj;
  try {
    r = JSON.parse(stdout.slice(start)) as Obj;
  } catch {
    return { ...empty, error: "tirion result-json was not valid JSON" };
  }
  const outcome = (r.outcome ?? {}) as Obj;
  const turn = (((r.usage ?? {}) as Obj).turn ?? {}) as Obj;
  const status = typeof outcome.status === "string" ? outcome.status : "unknown";
  const code = typeof r.exit_code === "number" ? r.exit_code : exitCode;
  const err = r.error;
  let error: string | null = null;
  if (typeof err === "string") error = err;
  else if (err && typeof err === "object") error = String((err as Obj).message ?? JSON.stringify(err));
  const ok = status === "completed" && code === 0;
  const finalText = typeof r.final_text === "string" ? r.final_text : "";
  // Tirion's own last line says why it stopped (e.g. a check it could not run); keep it next to the status.
  const lastLine = finalText.trim().split("\n").pop()?.trim().slice(0, 300) ?? "";
  return {
    ok,
    status,
    exitCode: code,
    finalText,
    sessionId: typeof r.session_id === "string" ? r.session_id : null,
    tokensIn: num(turn.input_tokens),
    tokensOut: num(turn.output_tokens),
    cost: num(turn.estimated_usd_micros) / 1_000_000,
    error: ok ? null : (error ?? `tirion ${status}, exit ${code}${lastLine ? `: ${lastLine}` : ""}`),
  };
}

function git(dir: string, args: string[], timeout = 60_000): string {
  const guard = checkGitCommand(args);
  if (!guard.ok) throw new Error(`guard rail: ${guard.violations.join("; ")}`);
  return execFileSync(gitBin(), ["-C", dir, ...args], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"], env: safeEnv() });
}

/** Paths of the worktrees that have exactly `branch` checked out. */
function worktreesHolding(repoDir: string, branch: string): string[] {
  const holders: string[] = [];
  let path: string | null = null;
  for (const line of git(repoDir, ["worktree", "list", "--porcelain"]).split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${branch}` && path) holders.push(path);
  }
  return holders;
}

/** Removes any partial worktree and branch for this finding, then makes a fresh one from baseRef. */
export function prepareCleanBranch(cfg: FixerConfig, findingId: string): { branch: string; worktree: string } {
  const branch = fixBranchName(findingId);
  // The branch-derived folder name must stay a single entry inside the worktree root.
  const worktree = resolveInside(cfg.worktreeRoot, branch.replace("/", "-"));
  mkdirSync(cfg.worktreeRoot, { recursive: true });
  if (existsSync(worktree)) {
    try {
      git(cfg.repoDir, ["worktree", "remove", "--force", worktree]);
    } catch {
      rmSync(worktree, { recursive: true, force: true });
    }
  }
  git(cfg.repoDir, ["worktree", "prune"]);
  // A worktree elsewhere (an earlier run with another worktree root) may still hold this branch.
  for (const holder of worktreesHolding(cfg.repoDir, branch)) {
    if (holder === worktree) continue;
    try {
      git(cfg.repoDir, ["worktree", "remove", "--force", holder]);
    } catch {
      // left for `git worktree prune`; branch -D below then reports the problem
    }
  }
  git(cfg.repoDir, ["worktree", "prune"]);
  const existing = git(cfg.repoDir, ["branch", "--list", branch]).trim();
  if (existing !== "") git(cfg.repoDir, ["branch", "-D", branch]);
  git(cfg.repoDir, ["worktree", "add", "-b", branch, worktree, cfg.baseRef]);
  return { branch, worktree };
}

/** Removes a fix worktree and its branch after a failed attempt (the branch is discarded). */
export function discardBranch(cfg: FixerConfig, branch: string, worktree: string): void {
  try {
    git(cfg.repoDir, ["worktree", "remove", "--force", worktree]);
  } catch {
    rmSync(worktree, { recursive: true, force: true });
    git(cfg.repoDir, ["worktree", "prune"]);
  }
  if (git(cfg.repoDir, ["branch", "--list", branch]).trim() !== "") git(cfg.repoDir, ["branch", "-D", branch]);
}

/** Runs Tirion once as an Omega subagent in the worktree. */
export async function runTirion(cfg: FixerConfig, worktree: string, task: string): Promise<{ run: SubagentRunResult; outcome: TirionOutcome }> {
  const profile = createShellSubagentProfile({
    id: "fixer-tirion",
    name: "Fixer (Tirion headless)",
    runtime: "code-agent",
    command: cfg.tirionBin ?? "tirion",
    args: buildTirionArgs(worktree, cfg),
    timeoutMs: cfg.timeoutMs,
  });
  // A little longer than Tirion's own --timeout, so Tirion can wrap up before Omega kills it.
  const hardLimit = cfg.timeoutMs + 30_000;
  const sandbox = new LocalSandbox({
    mode: "local",
    root: worktree,
    inheritEnv: false,
    secretEnv: [...TIRION_LOGIN_ENV, ...(cfg.secretEnv ?? [])],
    timeoutMs: hardLimit,
  });
  const runner = cfg.runner ?? new CommandSubagentRunner({ defaultTimeoutMs: hardLimit });
  const run = await runner.run({ task, profile, sandbox, timeoutMs: hardLimit, parent: { agentId: "fixer" } });
  let outcome = parseTirionResult(run.stdout, run.exitCode);
  if (run.status === "timed_out") outcome = { ...outcome, ok: false, status: "timed_out", error: `tirion timed out after ${run.durationMs} ms` };
  else if (run.status === "cancelled") outcome = { ...outcome, ok: false, status: "cancelled", error: "tirion run cancelled" };
  return { run, outcome };
}

function changedFiles(worktree: string): string[] {
  return git(worktree, ["status", "--porcelain", "--untracked-files=all"])
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => l.slice(3));
}

/**
 * One Fixer attempt for a confirmed finding. Never throws: every failure comes back as a ResultRecord
 * with next_status "discarded", or "needs_human" on the MAX_ATTEMPTS-th failure.
 */
export async function runFixer(finding: FindingRecord, cfg: FixerConfig, ctx: FixContext): Promise<FixResult> {
  const now = ctx.now ?? (() => new Date());
  const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now().getTime();
  let branch: string | null = null;
  let worktree: string | null = null;
  let tirion: TirionOutcome | null = null;
  let tokensIn = 0;
  let tokensOut = 0;
  let cost = 0;

  const record = (outcome: "ok" | "fail", next: FindingStatus, reason: string, evidence: string[]): ResultRecord => {
    const end = now();
    return {
      ts: end.toISOString(),
      run_id: ctx.runId,
      finding_id: finding.key,
      agent: "fixer(tirion)",
      step: ctx.step,
      outcome,
      next_status: next,
      reason,
      evidence,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      cost,
      duration_ms: end.getTime() - t0,
    };
  };
  const fail = (reason: string, evidence: string[] = []): FixResult => {
    if (branch && worktree) {
      try {
        discardBranch(cfg, branch, worktree);
      } catch (err) {
        evidence.push(`cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const next: FindingStatus = ctx.attempts + 1 >= MAX_ATTEMPTS ? "needs_human" : "discarded";
    return { result: record("fail", next, reason, evidence), branch: null, worktree: null, commit: null, tirion };
  };

  try {
    ({ branch, worktree } = prepareCleanBranch(cfg, finding.key));
  } catch (err) {
    return fail(`could not make a clean branch: ${err instanceof Error ? err.message : String(err)}`);
  }

  const retries = cfg.transientRetries ?? 2;
  const task = buildFixPrompt(finding);
  for (let attempt = 0; ; attempt++) {
    try {
      const { outcome } = await runTirion(cfg, worktree, task);
      tirion = outcome;
    } catch (err) {
      tirion = null;
      return fail(`could not start tirion: ${err instanceof Error ? err.message : String(err)}`);
    }
    tokensIn += tirion.tokensIn;
    tokensOut += tirion.tokensOut;
    cost += tirion.cost;
    if (tirion.exitCode !== TIRION_TRANSIENT_EXIT || attempt >= retries) break;
    await sleep(Math.min((cfg.backoffMs ?? 5_000) * 2 ** attempt, 120_000));
  }
  const session = tirion.sessionId ? [`tirion session ${tirion.sessionId}`] : [];
  if (!tirion.ok) return fail(tirion.error ?? "tirion failed", session);

  let files: string[];
  try {
    files = changedFiles(worktree);
  } catch (err) {
    return fail(`could not read the worktree: ${err instanceof Error ? err.message : String(err)}`, session);
  }
  if (files.length === 0) {
    const why = tirion.finalText.trim().split("\n").pop() ?? "";
    return fail(`tirion made no change${why ? `: ${why}` : ""}`, session);
  }

  let commit: string;
  try {
    git(worktree, ["add", "-A"]);
    git(worktree, ["commit", "-q", "-m", `fix(security): ${finding.rule} in ${finding.file} (${finding.key})`]);
    commit = git(worktree, ["rev-parse", "HEAD"]).trim();
  } catch (err) {
    return fail(`could not commit the fix: ${err instanceof Error ? err.message : String(err)}`, session);
  }
  const summary = tirion.finalText.trim().split("\n").pop() ?? "";
  return {
    result: record("ok", "testing", `tirion patched ${files.join(", ")}${summary ? `: ${summary}` : ""}`, [
      ...session,
      `branch ${branch} at ${commit.slice(0, 12)}`,
      `files: ${files.join(", ")}`,
    ]),
    branch,
    worktree,
    commit,
    tirion,
  };
}
