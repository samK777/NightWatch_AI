/**
 * Night-shift runner logic: resolve settings (CLI flag > environment / .env > documented default), check them
 * before anything runs, ingest a findings file, hand the findings to runOmega(), and summarise the result.
 * scripts/night-shift.ts is the thin command-line wrapper. Remediation, audit, validation and the sandbox are
 * NOT reimplemented here: everything after ingestion is runOmega().
 *
 * Input is a list of records (`unknown[]`): a findings file or the live Hunter's queue (src/hunter.ts) go through
 * the same run/summary code. withDeliverables adds the PR step and the Morning Report for the full night shift.
 */
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { ConfigError, loadAuditConfig, missingForLiveSonar } from "./audit/config.ts";
import type { FixerConfig } from "./fixer.ts";
import type { IngestResult } from "./ingest.ts";
import { ingestRecords, readFindingsFile } from "./ingest.ts";
import type { OmegaOptions, OmegaSummary } from "./omega.ts";
import { runOmega } from "./omega.ts";
import { DEFAULT_STATE_DIR, UnsafePathError, findExecutable, isSafeId, resolveAllowedDir, resolveInside } from "./paths.ts";
import { oneLine, redact } from "./runlog.ts";
import type { SandboxConfig } from "./sandbox.ts";
import { DEFAULT_LIMITS } from "./sandbox.ts";

/** Command-line options for util.parseArgs; each one overrides the environment variable named in ENV_FOR_FLAG. */
export const NIGHT_SHIFT_CLI_OPTIONS = {
  findings: { type: "string" },
  target: { type: "string" },
  "base-ref": { type: "string" },
  worktrees: { type: "string" },
  state: { type: "string" },
  runs: { type: "string" },
  "run-id": { type: "string" },
  image: { type: "string" },
  "test-command": { type: "string" },
  "prepare-command": { type: "string" },
  "junit-path": { type: "string" },
  "tirion-bin": { type: "string" },
  "timeout-ms": { type: "string" },
  "sandbox-timeout-ms": { type: "string" },
  concurrency: { type: "string" },
  "entry-point": { type: "string", multiple: true },
  "secret-env": { type: "string", multiple: true },
  // Not "--env-file": node itself consumes that flag anywhere in argv, even after the script name.
  dotenv: { type: "string" },
  "dry-run": { type: "boolean" },
  help: { type: "boolean" },
  // Live source (src/hunter.ts) instead of --findings; SONAR_PROJECT_KEY when the flag is absent.
  "from-sonar": { type: "string" },
  /** Fetch and save the live queue, print it, run nothing. */
  "hunt-only": { type: "boolean" },
  /** Morning Report folder; default NIGHTWATCH_REPORTS_DIR or "reports". */
  out: { type: "string" },
  /** tirion (default) or a scripted stand-in (scripts/standin-fixer.mjs) for demos of the guard rails. */
  fixer: { type: "string" },
  // Continuous mode (src/loop.ts).
  loop: { type: "boolean" },
  "poll-interval-ms": { type: "string" },
  "max-hours": { type: "string" },
  heartbeat: { type: "string" },
  /**
   * Start even though live SonarCloud re-analysis cannot run (no token / organization / project / scanner). Off by
   * default: every audited finding is then `blocked` -> needs_human (terminal), and the PR step is never reached.
   * Meant for supervised drills (kill / hang / soak tests) with a throwaway --state, never for a real night.
   */
  "allow-blocked-audit": { type: "boolean" },
  /** Work on at most N findings per pass (single pass: the first N queue records; --loop: the first N eligible per poll). */
  "max-findings": { type: "string" },
} as const;

/** The first `max` items, or all of them when no limit is set. */
export function capFindings<T>(items: readonly T[], max: number | undefined): T[] {
  return max === undefined ? [...items] : items.slice(0, max);
}

/** Settings the runner may print: labels whose values are paths, refs, names or numbers, never commands or tokens. */
export const PRINTABLE_SETTINGS: ReadonlySet<string> = new Set([
  "target repo",
  "base ref",
  "worktree root",
  "state dir",
  "runs dir",
  "sandbox image",
  "concurrency",
  "sonar host",
  "sonar project",
]);

/** The whitelisted settings, each value redacted and on one line, ready to print. */
export function printableSettings(settings: readonly [string, string][], env: NodeJS.ProcessEnv): string[] {
  return settings.filter(([k]) => PRINTABLE_SETTINGS.has(k)).map(([k, v]) => `${k}: ${sanitizeLogText(redact(v, env))}`);
}

/** Every control character (U+0000-U+001F, U+007F-U+009F): CR, LF, tab, ESC, ... One character per match, no backtracking. */
const CONTROL_CHAR_RE = /\p{Cc}/gu;

/**
 * Text from the command line, the environment, a findings file or an API, made safe for one log line: every control
 * character, CR and LF included, becomes a space, so a value cannot forge an extra line or move the cursor.
 */
export function sanitizeLogText(text: string): string {
  return String(text).replace(CONTROL_CHAR_RE, " ");
}

export const ENV_FOR_FLAG = {
  target: "NIGHTWATCH_TARGET_REPO",
  "base-ref": "NIGHTWATCH_BASE_REF",
  worktrees: "NIGHTWATCH_WORKTREE_ROOT",
  state: "NIGHTWATCH_STATE_DIR",
  runs: "NIGHTWATCH_RUNS_DIR",
  image: "NIGHTWATCH_SANDBOX_IMAGE",
  "test-command": "NIGHTWATCH_SANDBOX_TEST_COMMAND",
  "prepare-command": "NIGHTWATCH_SANDBOX_PREPARE_COMMAND",
  "junit-path": "NIGHTWATCH_SANDBOX_JUNIT_PATH",
  "tirion-bin": "NIGHTWATCH_TIRION_BIN",
  "timeout-ms": "NIGHTWATCH_TIRION_TIMEOUT_MS",
  "sandbox-timeout-ms": "NIGHTWATCH_SANDBOX_TIMEOUT_MS",
  concurrency: "NIGHTWATCH_CONCURRENCY",
} as const;
/** Comma-separated lists: flag (repeatable) or this variable. */
export const ENV_LISTS = { "entry-point": "NIGHTWATCH_ENTRY_POINTS", "secret-env": "NIGHTWATCH_SECRET_ENV" } as const;

export type NightShiftFlags = Partial<Record<keyof typeof NIGHT_SHIFT_CLI_OPTIONS, string | string[] | boolean>>;

export interface ResolvedConfig {
  /** Present only when there are no problems. */
  options: OmegaOptions | null;
  /** Everything that must be fixed before a real run. */
  problems: string[];
  /** Accepted risks the run should print (e.g. Sonar not configured under --allow-blocked-audit). */
  warnings: string[];
  /** Non-secret settings for the report header. */
  settings: [string, string][];
}

const DEFAULTS = {
  baseRef: "origin/main",
  worktrees: ".nightwatch/worktrees",
  state: DEFAULT_STATE_DIR,
  runs: "runs",
  testCommand: "npm test",
  tirionTimeoutMs: 600_000,
  sandboxTimeoutMs: 300_000,
  concurrency: 1,
} as const;

const list = (flag: string[] | undefined, envValue: string | undefined): string[] =>
  (flag && flag.length > 0 ? flag : (envValue ?? "").split(",")).map((s) => s.trim()).filter(Boolean);

/**
 * Settings -> OmegaOptions. Never throws for a bad setting; every problem is collected so one run of
 * `--dry-run` shows them all. Nothing is created on disk here.
 */
export function resolveNightShiftConfig(flags: NightShiftFlags, env: NodeJS.ProcessEnv, cwd: string = process.cwd()): ResolvedConfig {
  const problems: string[] = [];
  const warnings: string[] = [];
  const settings: [string, string][] = [];
  const str = (flag: keyof typeof ENV_FOR_FLAG): string | undefined => {
    const f = flags[flag];
    if (typeof f === "string" && f.trim() !== "") return f.trim();
    return env[ENV_FOR_FLAG[flag]]?.trim() || undefined;
  };
  const posInt = (flag: keyof typeof ENV_FOR_FLAG, fallback: number): number => {
    const v = str(flag);
    if (v === undefined) return fallback;
    const n = Number(v);
    if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n <= 0) {
      problems.push(`${flag} (${ENV_FOR_FLAG[flag]}) must be a positive integer, got ${JSON.stringify(v)}`);
      return fallback;
    }
    return n;
  };
  const dir = (flag: keyof typeof ENV_FOR_FLAG, fallback: string, label: string): string => {
    try {
      return resolveAllowedDir(resolve(cwd, str(flag) ?? fallback), [resolve(cwd), resolve(tmpdir())]);
    } catch (e) {
      problems.push(`${label}: ${e instanceof UnsafePathError ? e.message : String(e)}`);
      return resolve(cwd, fallback);
    }
  };

  // Target repository: required, never assumed to be the current directory.
  const targetRaw = str("target");
  let target = "";
  if (!targetRaw) {
    problems.push("target repository: set NIGHTWATCH_TARGET_REPO or --target to the local clone of the repository being fixed");
  } else {
    // A command-line path: it must sit under the working directory or the temp folder before it is looked at.
    try {
      target = resolveAllowedDir(resolve(cwd, targetRaw), [resolve(cwd), resolve(tmpdir())]);
    } catch (e) {
      problems.push(`target repository: ${e instanceof UnsafePathError ? e.message : String(e)}`);
    }
    if (target) {
      if (!existsSync(target) || !statSync(target).isDirectory()) problems.push(`target repository ${target} is not a directory`);
      else if (!existsSync(join(target, ".git"))) problems.push(`target repository ${target} is not a git clone (no .git)`);
      if (target === resolve(cwd)) problems.push(`target repository is the current directory (${target}); point it at the clone being scanned, not NightWatch itself`);
      settings.push(["target repo", target]);
    }
  }
  const baseRef = str("base-ref") ?? DEFAULTS.baseRef;
  const worktreeRoot = dir("worktrees", DEFAULTS.worktrees, "worktree root");
  if (target && !relative(target, worktreeRoot).startsWith("..") && !isAbsolute(relative(target, worktreeRoot))) {
    problems.push(`worktree root ${worktreeRoot} is inside the target repository; it must be outside`);
  }
  const stateDir = dir("state", DEFAULTS.state, "state dir");
  const runsDir = dir("runs", DEFAULTS.runs, "runs dir");
  settings.push(["base ref", baseRef], ["worktree root", worktreeRoot], ["state dir", stateDir], ["runs dir", runsDir]);

  // Sandbox: the image is specific to the target, so there is no default.
  const image = str("image");
  if (!image) problems.push("sandbox image: set NIGHTWATCH_SANDBOX_IMAGE or --image to the Docker image holding the target's dependencies");
  const sandbox: SandboxConfig = {
    image: image ?? "",
    testCommand: str("test-command") ?? DEFAULTS.testCommand,
    ...(str("prepare-command") ? { prepareCommand: str("prepare-command") as string } : {}),
    ...(str("junit-path") ? { junitPath: str("junit-path") as string } : {}),
    timeoutMs: posInt("sandbox-timeout-ms", DEFAULTS.sandboxTimeoutMs),
    cpus: DEFAULT_LIMITS.cpus,
    memory: DEFAULT_LIMITS.memory,
  };
  settings.push(["sandbox image", sandbox.image || "(missing)"], ["test command", sandbox.testCommand]);

  // Fixer (Tirion). Only the names of host variables Tirion may see are configured here, never values.
  const secretEnv = list(flags["secret-env"] as string[] | undefined, env[ENV_LISTS["secret-env"]]);
  const fixer: FixerConfig = {
    repoDir: target,
    worktreeRoot,
    baseRef,
    timeoutMs: posInt("timeout-ms", DEFAULTS.tirionTimeoutMs),
    ...(secretEnv.length > 0 ? { secretEnv } : {}),
    ...(str("tirion-bin") ? { tirionBin: str("tirion-bin") as string } : {}),
  };
  const entryPoints = list(flags["entry-point"] as string[] | undefined, env[ENV_LISTS["entry-point"]]);
  const concurrency = posInt("concurrency", DEFAULTS.concurrency);
  settings.push(["tirion", fixer.tirionBin ?? "tirion (default on PATH)"], ["concurrency", String(concurrency)]);

  // SonarCloud: every audited finding goes through it, and a blocked audit is terminal (needs_human), so a
  // run with incomplete Sonar settings or no scanner would burn every finding. Refuse to start instead.
  // A scanner installed in this project's node_modules is used by absolute path unless SONAR_SCANNER says otherwise.
  const localScanner = join(cwd, "node_modules", ".bin", "sonar-scanner-npm");
  const auditEnv: NodeJS.ProcessEnv = { ...env };
  if (!env.SONAR_SCANNER?.trim() && existsSync(localScanner)) auditEnv.SONAR_SCANNER = localScanner;
  let auditConfig: ReturnType<typeof loadAuditConfig> | null = null;
  try {
    auditConfig = loadAuditConfig(auditEnv);
  } catch (e) {
    problems.push(e instanceof ConfigError ? e.message : String(e));
  }
  const allowBlockedAudit = flags["allow-blocked-audit"] === true;
  if (auditConfig?.github.token && !auditConfig.github.repo) {
    warnings.push("GITHUB_TOKEN is set but GITHUB_REPO is not: no pull requests will be opened, fixes stay on this machine. Set GITHUB_REPO=owner/repo in .env");
  }
  if (auditConfig) {
    const missing = missingForLiveSonar(auditConfig);
    const scanner = findExecutable(auditConfig.sonar.scanner, env);
    const sonarProblems: string[] = [];
    if (missing.length > 0) sonarProblems.push(`SonarCloud settings missing: ${missing.join(", ")} (set them in .env or the environment)`);
    if (!scanner) sonarProblems.push(`SonarCloud scanner "${auditConfig.sonar.scanner}" not found: install @sonar/scan (npm install) or set SONAR_SCANNER to its absolute path`);
    if (allowBlockedAudit) {
      for (const p of sonarProblems) warnings.push(`${p}; --allow-blocked-audit: every audit will be blocked (needs_human), no PR step`);
    } else {
      problems.push(...sonarProblems);
    }
    settings.push(["sonar host", auditConfig.sonar.hostUrl], ["sonar project", auditConfig.sonar.projectKey ?? "(missing)"], ["scanner", scanner ?? "(not found)"]);
  }

  // --run-id, else NW_RUN_ID (set by the supervisor so a restarted runner keeps writing the same run).
  const runIdRaw = typeof flags["run-id"] === "string" && flags["run-id"].trim() !== "" ? flags["run-id"].trim() : env.NW_RUN_ID?.trim() || undefined;
  const runId = runIdRaw !== undefined && isSafeId(runIdRaw) ? runIdRaw : undefined;
  if (runIdRaw !== undefined && runId === undefined) problems.push("run id (--run-id or NW_RUN_ID) may contain only letters, digits, '.', '_' and '-'");
  const options: OmegaOptions | null =
    problems.length > 0 || !auditConfig
      ? null
      : {
          stateDir,
          runsDir,
          ...(runId ? { runId } : {}),
          concurrency,
          env,
          remediation: { fixer, sandbox, ...(entryPoints.length > 0 ? { validator: { entryPoints } } : {}) },
          audit: { repoDir: target, config: auditConfig },
        };
  return { options, problems, warnings, settings };
}

export interface NightShiftReport {
  run_id: string;
  started_at: string;
  finished_at: string;
  findings_file: string;
  ingest: Omit<IngestResult, "findings"> & { accepted: number };
  omega: OmegaSummary;
}

export interface NightShiftDeps {
  runOmega: typeof runOmega;
  now: () => Date;
}

/** Reads `findingsPath`, converts it, and runs Omega on the valid findings. Throws only for an unreadable file. */
export async function runNightShift(
  findingsPath: string,
  options: OmegaOptions,
  deps: Partial<NightShiftDeps> = {},
): Promise<NightShiftReport> {
  return runNightShiftRecords(readFindingsFile(findingsPath), findingsPath, options, deps);
}

/**
 * Converts `records` (a findings file's content or the live Hunter's queue) and runs Omega on the valid ones.
 * `source` names where they came from in the report (a file path or "sonar:<projectKey>").
 */
export async function runNightShiftRecords(
  records: unknown,
  source: string,
  options: OmegaOptions,
  deps: Partial<NightShiftDeps> = {},
): Promise<NightShiftReport> {
  const d: NightShiftDeps = { runOmega, now: () => new Date(), ...deps };
  const started = d.now();
  const ingest = ingestRecords(records);
  const omega = await d.runOmega(ingest.findings, options);
  const { findings, ...rest } = ingest;
  return {
    run_id: omega.run_id,
    started_at: started.toISOString(),
    finished_at: d.now().toISOString(),
    findings_file: source,
    ingest: { ...rest, accepted: findings.length },
    omega,
  };
}

/**
 * The full night shift on top of the checked settings: the PR step (draft PR on GITHUB_REPO, or a local proposal
 * without a token; never a merge) and the Morning Report, rewritten after every finding and at the end.
 * `reportsDir` must sit under the working directory (the reporter's root).
 */
export function withDeliverables(options: OmegaOptions, reportsDir: string, cwd: string = process.cwd()): OmegaOptions {
  const dir = resolveAllowedDir(resolve(cwd, reportsDir), [resolve(cwd)]);
  return {
    ...options,
    pr: { config: options.audit.config },
    report: { reportsDir: dir, root: resolve(cwd), ...(options.runId ? { runId: options.runId } : {}) },
  };
}

/** 1 when a finding hit an unexpected error or a failed workflow (its saved state resumes next run), else 0. */
export function exitCodeFor(report: NightShiftReport): 0 | 1 {
  return report.omega.counts.failed > 0 ? 1 : 0;
}

function summaryOutcomes(report: NightShiftReport, env: NodeJS.ProcessEnv) {
  return report.omega.outcomes.map((o) => ({
    finding_id: o.finding_id,
    disposition: o.disposition,
    status: o.status,
    routes: o.routes,
    attempts: o.remediation?.attempts ?? null,
    branch: o.remediation?.branch ?? null,
    commit: o.remediation?.commit ?? null,
    audit_verdict: o.audit?.decision.verdict ?? null,
    /** Why the finding stopped or passed: the Auditor's reason, else the last workflow step's. */
    reason: oneLine(redact(o.audit?.result.reason ?? o.remediation?.results.at(-1)?.reason ?? "", env)) || null,
    error: o.error === null ? null : oneLine(redact(o.error, env)),
  }));
}

/** Human-readable summary; secrets known to `env` are redacted from every line. */
export function formatReport(report: NightShiftReport, env: NodeJS.ProcessEnv = process.env): string {
  const out: string[] = [];
  const i = report.ingest;
  out.push(`night-shift run ${report.run_id}  (${report.started_at} -> ${report.finished_at})`);
  out.push(`input: ${report.findings_file}: ${i.total} record(s), ${i.accepted} accepted, ${i.rejected.length} rejected, ${i.rewrittenKeys.length} key(s) rewritten`);
  for (const r of i.rejected) out.push(`  rejected #${r.index}${r.key ? ` (${r.key})` : ""}: ${r.reason}`);
  for (const k of i.rewrittenKeys) out.push(`  key rewritten #${k.index}: ${JSON.stringify(k.from)} -> ${k.to}`);
  for (const n of i.notes) out.push(`  note #${n.index} (${n.key}): ${n.note}`);
  out.push(`omega: ${Object.entries(report.omega.counts).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  for (const o of summaryOutcomes(report, env)) {
    const why = o.error ?? (o.disposition === "ready_for_pr" ? null : o.reason);
    out.push(`  ${o.finding_id}  ${o.disposition}  ${o.status ?? "-"}${why ? `  ${why}` : ""}`);
  }
  return out.map((l) => sanitizeLogText(redact(l, env))).join("\n");
}

/** Writes <runsDir>/night-shift-<run_id>.summary.json (temp file + rename) and returns its path. */
export function writeSummary(report: NightShiftReport, runsDir: string, env: NodeJS.ProcessEnv = process.env): string {
  mkdirSync(runsDir, { recursive: true });
  const path = resolveInside(runsDir, `night-shift-${report.run_id}.summary.json`);
  const body = {
    run_id: report.run_id,
    started_at: report.started_at,
    finished_at: report.finished_at,
    findings_file: report.findings_file,
    ingest: report.ingest,
    counts: report.omega.counts,
    outcomes: summaryOutcomes(report, env),
  };
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, redact(`${JSON.stringify(body, null, 2)}\n`, env));
  renameSync(tmp, path);
  return path;
}
