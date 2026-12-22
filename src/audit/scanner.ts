/**
 * Re-analysis of one fix branch: check the exact tested commit out into a throwaway detached worktree,
 * run the SonarQube scanner there with `sonar.branch.name=fix/<id>`, wait for SonarQube to process the
 * report, then compare the branch with the main branch (src/audit/sonar.ts) and read its quality gate.
 *
 * The token reaches the scanner only through its environment (SONAR_TOKEN), never the command line, and
 * GITHUB_TOKEN is removed from that environment. The fix branch must still point at the audited commit.
 * Nothing is pushed or committed; the worktree is removed afterwards even on failure.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { FindingRecord } from "../contracts.ts";
import { fixBranchName } from "../contracts.ts";
import { checkGitCommand } from "../guardrails.ts";
import type { AuditConfig, SonarConfig } from "./config.ts";
import { missingForLiveSonar, sameSonarProject } from "./config.ts";
import type { FetchLike } from "./http.ts";
import { SonarClient, SonarError, buildEvidence, waitForTask } from "./sonar.ts";
import type { SonarEvidence } from "./types.ts";

/** Default limit for one scanner run (the first run also downloads the scanner engine). */
export const SCAN_TIMEOUT_MS = 15 * 60_000;
/** Bytes of scanner output kept for error messages. */
const OUTPUT_TAIL = 8_192;

/**
 * Absolute path of a program, looked up only in absolute PATH entries. Relative entries such as "." or an
 * empty segment are skipped, so a file planted in the working directory is never run. Null when not found.
 */
export function resolveExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathVar = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : delimiter;
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathVar.split(sep)) {
    const d = dir.trim().replace(/^"(.*)"$/, "$1");
    if (d === "" || !isAbsolute(d)) continue;
    for (const ext of exts) {
      const candidate = join(d, `${name}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** taskkill from the Windows system folder, never from PATH. */
const TASKKILL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");

let gitPath: string | null = null;
function gitBinary(): string {
  gitPath ??= resolveExecutable("git");
  if (!gitPath) throw new Error("git was not found in any absolute PATH directory");
  return gitPath;
}

export interface CommandResult {
  code: number | null;
  /** stdout and stderr together, tail only. */
  output: string;
  timedOut: boolean;
  spawnError?: string;
}

export type RunCommand = (
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<CommandResult>;

export type RunGit = (repoDir: string, args: string[]) => string;

/** Report written by the scanner: ceTaskId, dashboardUrl, serverUrl, ... */
export interface ReportTask {
  ceTaskId: string;
  dashboardUrl: string | null;
  ceTaskUrl: string | null;
}

export function parseReportTask(text: string, expectedProject?: string): ReportTask {
  const kv = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  if (expectedProject && kv.has("projectKey") && kv.get("projectKey") !== expectedProject) {
    throw new SonarError("scan_failed", "report-task.txt identifies a different verify project");
  }
  const ceTaskId = kv.get("ceTaskId");
  if (!ceTaskId) throw new SonarError("scan_failed", "report-task.txt has no ceTaskId");
  return { ceTaskId, dashboardUrl: kv.get("dashboardUrl") || null, ceTaskUrl: kv.get("ceTaskUrl") || null };
}

function checkVerifyProject(cfg: SonarConfig): void {
  if (sameSonarProject(cfg.projectKey, cfg.verifyProjectKey)) {
    throw new SonarError("not_configured", "SONAR_VERIFY_PROJECT_KEY must differ from SONAR_PROJECT_KEY");
  }
}

/** Scanner -D options. The token is deliberately absent (see scannerEnv). */
export function scannerArgs(cfg: SonarConfig, o: { branch: string; baseDir: string; workDir: string; version?: string }): string[] {
  // With a verify project the fix goes to that project's main branch, so no branch name is sent.
  checkVerifyProject(cfg);
  const verify = cfg.verifyProjectKey?.trim() || null;
  const args = [
    `-Dsonar.host.url=${cfg.hostUrl}`,
    `-Dsonar.projectKey=${verify ?? cfg.projectKey ?? ""}`,
    ...(verify ? [] : [`-Dsonar.branch.name=${o.branch}`]),
    `-Dsonar.projectBaseDir=${o.baseDir}`,
    `-Dsonar.working.directory=${o.workDir}`,
    ...(o.version ? [`-Dsonar.projectVersion=${o.version}`] : []),
  ];
  if (cfg.organization) args.splice(2, 0, `-Dsonar.organization=${cfg.organization}`);
  return args;
}

/** The scanner's environment: the caller's, plus SONAR_TOKEN and SONAR_HOST_URL, minus GITHUB_TOKEN. */
export function scannerEnv(cfg: SonarConfig, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, SONAR_TOKEN: cfg.token ?? "", SONAR_HOST_URL: cfg.hostUrl };
  delete env.GITHUB_TOKEN;
  return env;
}

const UNSAFE_FOR_CMD = /["%!\r\n^]/;

/**
 * Spawns a command and collects its output. On Windows the npm shim (`sonar-scanner-npm.cmd`) needs a
 * shell, so each argument is quoted and arguments cmd.exe could expand are refused.
 */
export const defaultRunCommand: RunCommand = (command, args, opts) =>
  new Promise((resolve) => {
    const win = process.platform === "win32";
    if (win && [command, ...args].some((a) => UNSAFE_FOR_CMD.test(a))) {
      resolve({ code: null, output: "", timedOut: false, spawnError: "argument contains characters cmd.exe would expand" });
      return;
    }
    const child = win
      ? spawn([command, ...args].map((a) => `"${a}"`).join(" "), { cwd: opts.cwd, env: opts.env, shell: true, windowsHide: true })
      : spawn(command, args, { cwd: opts.cwd, env: opts.env });
    let output = "";
    const keep = (b: Buffer): void => {
      output = (output + b.toString("utf8")).slice(-OUTPUT_TAIL);
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    let timedOut = false;
    let done = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (win && child.pid) {
        try {
          execFileSync(TASKKILL, ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        } catch {
          child.kill();
        }
      } else child.kill("SIGKILL");
    }, opts.timeoutMs);
    const finish = (r: CommandResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    child.on("error", (e) => finish({ code: null, output, timedOut, spawnError: e.message }));
    child.on("close", (code) => finish({ code, output, timedOut }));
  });

/** Runs an allowed git command and returns stdout; ../guardrails.ts decides what is allowed. */
export const defaultRunGit: RunGit = (repoDir, args) => {
  const g = checkGitCommand(args);
  if (!g.ok) throw new Error(`git ${args.join(" ")} refused: ${g.violations.join("; ")}`);
  return execFileSync(gitBinary(), ["-C", repoDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
};

export interface ReanalyzeInput {
  /** Clone of the scanned repository that holds the fix branch. */
  repoDir: string;
  finding: FindingRecord;
  branch: string;
  commit: string;
}

export interface ReanalyzeDeps {
  fetch?: FetchLike;
  run?: RunCommand;
  git?: RunGit;
  /** Base environment for the scanner; default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Where the temporary worktree goes; default the OS temp folder. */
  tmpRoot?: string;
  scanTimeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const redact = (text: string, token: string | null): string => (token ? text.split(token).join("[REDACTED]") : text);

// Within this process, queue each scratch main from checkout through the final evidence check.
// Other processes can still write to Sonar, so the queue cannot replace checking the analysis ID.
const scratchTails = new Map<string, Promise<void>>();

/** Re-analyses the fix branch and returns what SonarQube says about it. Throws SonarError on any failure. */
export async function reanalyze(input: ReanalyzeInput, cfg: AuditConfig, deps: ReanalyzeDeps = {}): Promise<SonarEvidence> {
  const missing = missingForLiveSonar(cfg);
  if (missing.length > 0) throw new SonarError("not_configured", `live SonarQube is not configured (missing ${missing.join(", ")})`);
  const expected = fixBranchName(input.finding.key);
  if (input.branch !== expected) throw new SonarError("integrity", `branch '${input.branch}' is not '${expected}'`);

  checkVerifyProject(cfg.sonar);
  const verifyProjectKey = cfg.sonar.verifyProjectKey?.trim();
  const snapshot = { ...cfg, sonar: { ...cfg.sonar, verifyProjectKey } };
  if (!verifyProjectKey) return scan(input, snapshot, deps);

  const key = JSON.stringify([new URL(cfg.sonar.hostUrl).origin, verifyProjectKey]);
  const previous = scratchTails.get(key) ?? Promise.resolve();
  const result = previous.then(() => scan(input, snapshot, deps));
  const tail = result.then(() => {}, () => {});
  scratchTails.set(key, tail);
  try {
    return await result;
  } finally {
    if (scratchTails.get(key) === tail) scratchTails.delete(key);
  }
}

async function scan(input: ReanalyzeInput, cfg: AuditConfig, deps: ReanalyzeDeps): Promise<SonarEvidence> {
  const git = deps.git ?? defaultRunGit;
  const run = deps.run ?? defaultRunCommand;
  const client = new SonarClient(cfg.sonar, deps.fetch);
  // Where the fix's analysis lands: the verify project's main branch, or the fix branch of the real project.
  const verifyKey = cfg.sonar.verifyProjectKey;
  const fixClient = verifyKey ? new SonarClient({ ...cfg.sonar, projectKey: verifyKey }, deps.fetch) : client;
  const fixBranch = verifyKey ? null : input.branch;

  let tip: string;
  try {
    tip = git(input.repoDir, ["rev-parse", "--verify", `refs/heads/${input.branch}^{commit}`]).trim();
  } catch (e) {
    throw new SonarError("integrity", `cannot read ${input.branch}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!tip.toLowerCase().startsWith(input.commit.toLowerCase())) {
    throw new SonarError("integrity", `${input.branch} moved to ${tip.slice(0, 12)} after commit ${input.commit.slice(0, 12)} was tested`);
  }

  const tmp = mkdtempSync(join(deps.tmpRoot ?? tmpdir(), "nw-sonar-"));
  const trees: string[] = [];

  /** Checks a commit out into its own folder, scans it and waits until SonarQube has processed the report. */
  const analyse = async (commit: string, name: string, version?: string) => {
    const tree = join(tmp, name);
    const work = join(tmp, `${name}-scannerwork`);
    try {
      git(input.repoDir, ["worktree", "add", "--detach", tree, commit]);
      trees.push(tree);
    } catch (e) {
      throw new SonarError("scan_failed", `cannot check out ${commit.slice(0, 12)}: ${e instanceof Error ? e.message : String(e)}`);
    }

    const r = await run(cfg.sonar.scanner, scannerArgs(cfg.sonar, { branch: input.branch, baseDir: tree, workDir: work, version }), {
      cwd: tree,
      env: scannerEnv(cfg.sonar, deps.env ?? process.env),
      timeoutMs: deps.scanTimeoutMs ?? SCAN_TIMEOUT_MS,
    });
    const tail = redact(r.output.trim().split(/\r?\n/).slice(-5).join(" | "), cfg.sonar.token);
    if (r.spawnError) throw new SonarError("scan_failed", `could not start ${cfg.sonar.scanner}: ${r.spawnError}`);
    if (r.timedOut) throw new SonarError("timeout", `scanner timed out; last output: ${tail}`);
    if (r.code !== 0) throw new SonarError("scan_failed", `scanner exited ${r.code}; last output: ${tail}`);

    const reportPath = join(work, "report-task.txt");
    if (!existsSync(reportPath)) throw new SonarError("scan_failed", "scanner finished without writing report-task.txt");
    const report = parseReportTask(readFileSync(reportPath, "utf8"), verifyKey ?? undefined);

    const task = await waitForTask(fixClient, report.ceTaskId, {
      timeoutMs: cfg.sonar.taskTimeoutMs,
      intervalMs: deps.pollIntervalMs,
      sleep: deps.sleep,
      now: deps.now,
    });
    return { report, task };
  };

  try {
    const { report, task } = await analyse(tip, "src");
    let analysisId: string | undefined;
    if (verifyKey) {
      if (!task.analysisId?.trim()) throw new SonarError("task_failed", `verify task ${task.id} has no analysisId`);
      analysisId = task.analysisId;
      await fixClient.assertLatestAnalysis(analysisId, tip);
    }
    const [base, branchIssues, gate] = await Promise.all([
      client.securityIssues(null),
      fixClient.securityIssues(fixBranch),
      fixClient.qualityGate(fixBranch, analysisId),
    ]);
    if (analysisId) await fixClient.assertLatestAnalysis(analysisId, tip);
    if (verifyKey && gate.status !== "OK") {
      // The verify project's main keeps what this fix introduced as "new code", which would fail the gate for
      // every later fix. Scan the code before the fix under its own version: with the "previous version" new
      // code definition, the next fix is then compared with this clean baseline. This verdict is unaffected.
      try {
        const before = git(input.repoDir, ["rev-parse", "--verify", `${tip}^1^{commit}`]).trim();
        await analyse(before, "baseline", `nightwatch-baseline-${tip.slice(0, 12)}`);
      } catch (e) {
        const why = redact(e instanceof Error ? e.message : String(e), cfg.sonar.token).replace(/\s+/g, " ");
        process.stderr.write(`verify project baseline not reset; the next fix may be rejected: ${why}\n`);
      }
    }
    return buildEvidence({
      finding: input.finding,
      branch: input.branch,
      commit: tip,
      analysisTaskId: report.ceTaskId,
      base,
      branchIssues,
      gate,
      dashboardUrl: report.dashboardUrl ?? fixClient.dashboardUrl(fixBranch),
    });
  } finally {
    for (const tree of trees) {
      try {
        git(input.repoDir, ["worktree", "remove", "--force", tree]);
      } catch {
        // the folder is deleted below; `git worktree prune` clears the stale entry later
      }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}
