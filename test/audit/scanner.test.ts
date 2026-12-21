import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FindingRecord } from "../../src/contracts.ts";
import { loadAuditConfig } from "../../src/audit/config.ts";
import type { CommandResult, RunCommand } from "../../src/audit/scanner.ts";
import { defaultRunCommand, parseReportTask, reanalyze, resolveExecutable, scannerArgs, scannerEnv } from "../../src/audit/scanner.ts";
import { SonarError } from "../../src/audit/sonar.ts";
import { FakeHttp } from "./fake-http.ts";

const TOKEN = "sqa_scanner_secret_99";
const PROJECT = "proj";
const cfg = loadAuditConfig({ SONAR_TOKEN: TOKEN, SONAR_ORGANIZATION: "org", SONAR_PROJECT_KEY: PROJECT });

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const FINDING: FindingRecord = {
  key: "F1",
  rule: "javascript:S2076",
  type: "VULNERABILITY",
  severity: "BLOCKER",
  file: "src/greet.js",
  line_range: { start: 2, end: 2 },
  message: "OS command from user data",
};

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** A repo with main and fix/F1 one commit ahead; returns the fix commit. */
function makeRepo(): { repo: string; commit: string } {
  const repo = tmp("nw-scan-repo-");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "core.autocrlf", "false");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "greet.js"), "const x = 1;\nexec(userInput);\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "switch", "-q", "-c", "fix/F1");
  writeFileSync(join(repo, "src", "greet.js"), "const x = 1;\nsafe(userInput);\n");
  git(repo, "commit", "-q", "-am", "fix");
  const commit = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-q", "main");
  return { repo, commit };
}

const arg = (args: string[], name: string): string | undefined => args.find((a) => a.startsWith(`-D${name}=`))?.slice(name.length + 3);

interface ScanCall {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  fileAtScan: string;
}

/** Stand-in scanner: records the call and writes report-task.txt like the real one. */
function fakeScanner(result: Partial<CommandResult> = {}, calls: ScanCall[] = []): RunCommand {
  return async (command, args, opts) => {
    calls.push({ command, args, cwd: opts.cwd, env: opts.env, fileAtScan: readFileSync(join(opts.cwd, "src", "greet.js"), "utf8") });
    const work = arg(args, "sonar.working.directory")!;
    if ((result.code ?? 0) === 0 && !result.timedOut) {
      mkdirSync(work, { recursive: true });
      writeFileSync(join(work, "report-task.txt"), `projectKey=${arg(args, "sonar.projectKey")}\nceTaskId=T42\ndashboardUrl=https://sonarcloud.io/dashboard?id=proj&branch=fix%2FF1\n`);
    }
    return { code: 0, output: "INFO: EXECUTION SUCCESS", timedOut: false, ...result };
  };
}

function fakeSonar(opts: { branchIssues?: unknown[]; gate?: string; task?: string } = {}): FakeHttp {
  const base = [{ key: "B", rule: FINDING.rule, component: `${PROJECT}:src/greet.js`, line: 2, type: "VULNERABILITY", status: "OPEN", message: FINDING.message }];
  return new FakeHttp()
    .on("GET", "/api/ce/task", { json: { task: { id: "T42", status: opts.task ?? "SUCCESS" } } })
    .on("GET", "/api/issues/search", (c) => {
      const issues = c.url.searchParams.has("branch") ? (opts.branchIssues ?? []) : base;
      return { json: { paging: { total: issues.length }, issues } };
    })
    .on("GET", "/api/hotspots/search", { json: { paging: { total: 0 }, hotspots: [] } })
    .on("GET", "/api/qualitygates/project_status", { json: { projectStatus: { status: opts.gate ?? "OK", conditions: [] } } });
}

test("parseReportTask reads the task id and dashboard", () => {
  assert.deepEqual(parseReportTask("organization=o\r\nceTaskId=AX1\r\ndashboardUrl=https://h/d?id=p\r\nceTaskUrl=https://h/api/ce/task?id=AX1\r\n"), {
    ceTaskId: "AX1",
    dashboardUrl: "https://h/d?id=p",
    ceTaskUrl: "https://h/api/ce/task?id=AX1",
  });
  assert.throws(() => parseReportTask("projectKey=p\n"), (e: unknown) => e instanceof SonarError && e.kind === "scan_failed");
});

test("the token goes to the scanner through its environment only; GITHUB_TOKEN is removed", () => {
  const args = scannerArgs(cfg.sonar, { branch: "fix/F1", baseDir: "/w/src", workDir: "/w/work" });
  assert.deepEqual(args, [
    "-Dsonar.host.url=https://sonarcloud.io",
    "-Dsonar.projectKey=proj",
    "-Dsonar.organization=org",
    "-Dsonar.branch.name=fix/F1",
    "-Dsonar.projectBaseDir=/w/src",
    "-Dsonar.working.directory=/w/work",
  ]);
  assert.ok(!args.join(" ").includes(TOKEN));
  const env = scannerEnv(cfg.sonar, { PATH: "/bin", GITHUB_TOKEN: "ghp_x", SONAR_TOKEN: "old" });
  assert.deepEqual(env, { PATH: "/bin", SONAR_TOKEN: TOKEN, SONAR_HOST_URL: "https://sonarcloud.io" });
});

test("reanalyze scans the tested commit in a throwaway worktree and returns Sonar's verdict", async () => {
  const { repo, commit } = makeRepo();
  const root = tmp("nw-scan-tmp-");
  const calls: ScanCall[] = [];
  const http = fakeSonar();
  const e = await reanalyze({ repoDir: repo, finding: FINDING, branch: "fix/F1", commit: commit.slice(0, 12) }, cfg, {
    fetch: http.fetch,
    run: fakeScanner({}, calls),
    env: { PATH: process.env.PATH, GITHUB_TOKEN: "ghp_secret" },
    tmpRoot: root,
    sleep: async () => {},
  });

  assert.equal(calls.length, 1);
  const c = calls[0]!;
  assert.equal(c.command, "sonar-scanner-npm");
  assert.equal(c.fileAtScan, "const x = 1;\nsafe(userInput);\n", "scanned the fix commit, not main");
  assert.equal(arg(c.args, "sonar.branch.name"), "fix/F1");
  assert.equal(arg(c.args, "sonar.projectBaseDir"), c.cwd);
  assert.equal(c.env.SONAR_TOKEN, TOKEN);
  assert.equal(c.env.GITHUB_TOKEN, undefined);

  assert.deepEqual(e, {
    branch: "fix/F1",
    commit,
    analysis_task_id: "T42",
    original_still_present: null,
    new_security_issues: [],
    quality_gate: "OK",
    failed_conditions: [],
    dashboard_url: "https://sonarcloud.io/dashboard?id=proj&branch=fix%2FF1",
  });
  assert.equal(http.callsTo("/api/ce/task")[0]!.url.searchParams.get("id"), "T42");
  assert.equal(http.callsTo("/api/project_analyses/search").length, 0);
  assert.equal(http.callsTo("/api/qualitygates/project_status")[0]!.url.searchParams.get("branch"), "fix/F1");

  // Cleaned up: no temp folder left, only the main worktree registered, main still checked out.
  assert.deepEqual(readdirSync(root), []);
  assert.equal(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
  assert.equal(git(repo, "branch", "--show-current"), "main");
});

test("with a verify project the fix is scanned as that project's main branch and compared with the real main", async () => {
  const { repo, commit } = makeRepo();
  const vcfg = loadAuditConfig({ SONAR_TOKEN: TOKEN, SONAR_ORGANIZATION: "org", SONAR_PROJECT_KEY: PROJECT, SONAR_VERIFY_PROJECT_KEY: "verify" });
  const base = [{ key: "B", rule: FINDING.rule, component: `${PROJECT}:src/greet.js`, line: 2, type: "VULNERABILITY", status: "OPEN", message: FINDING.message }];
  const added = [{ key: "V", rule: "javascript:S5146", component: "verify:src/greet.js", line: 1, type: "VULNERABILITY", status: "OPEN", message: "redirect" }];
  const http = new FakeHttp()
    .on("GET", "/api/ce/task", { json: { task: { id: "T42", status: "SUCCESS", componentKey: "verify", analysisId: "A42" } } })
    .on("GET", "/api/project_analyses/search", { json: { analyses: [{ key: "A42", revision: commit }] } })
    .on("GET", "/api/issues/search", (c) => {
      const issues = c.url.searchParams.get("componentKeys") === "verify" ? added : base;
      return { json: { paging: { total: issues.length }, issues } };
    })
    .on("GET", "/api/hotspots/search", { json: { paging: { total: 0 }, hotspots: [] } })
    .on("GET", "/api/qualitygates/project_status", { json: { projectStatus: { status: "OK", conditions: [] } } });
  const calls: ScanCall[] = [];
  const e = await reanalyze({ repoDir: repo, finding: FINDING, branch: "fix/F1", commit }, vcfg, {
    fetch: http.fetch,
    run: fakeScanner({}, calls),
    tmpRoot: tmp("nw-scan-tmp-"),
    sleep: async () => {},
  });
  const c = calls[0]!;
  assert.equal(arg(c.args, "sonar.projectKey"), "verify");
  assert.equal(arg(c.args, "sonar.branch.name"), undefined, "no branch: the verify project's main branch");
  assert.equal(c.fileAtScan, "const x = 1;\nsafe(userInput);\n");
  for (const call of [...http.callsTo("/api/issues/search"), ...http.callsTo("/api/qualitygates/project_status")]) {
    assert.equal(call.url.searchParams.has("branch"), false);
  }
  assert.equal(http.callsTo("/api/qualitygates/project_status")[0]!.url.search, "?analysisId=A42");
  const checks = http.callsTo("/api/project_analyses/search");
  assert.equal(checks.length, 2);
  for (const check of checks) {
    assert.equal(check.url.searchParams.get("project"), "verify");
    assert.equal(check.url.searchParams.get("ps"), "1");
  }
  assert.equal(http.calls.at(-1), checks[1]);
  assert.equal(e.original_still_present, null, "the targeted issue is gone from the verify analysis");
  assert.deepEqual(e.new_security_issues.map((i) => [i.rule, i.file]), [["javascript:S5146", "src/greet.js"]]);
});

const scratch = { ...cfg, sonar: { ...cfg.sonar, verifyProjectKey: "verify" } };
const task = { id: "T42", status: "SUCCESS", componentKey: "verify", analysisId: "A42" };
const latestPath = "/api/project_analyses/search";

function scratchHttp(commit: string): FakeHttp {
  return fakeSonar()
    .on("GET", "/api/ce/task", { json: { task } })
    .on("GET", latestPath, { json: { analyses: [{ key: task.analysisId, revision: commit }] } });
}

test("scratch must differ from the baseline, including programmatic config before any git or scan", async () => {
  assert.throws(() => loadAuditConfig({ SONAR_PROJECT_KEY: PROJECT, SONAR_VERIFY_PROJECT_KEY: ` ${PROJECT} ` }), /must differ/);
  const invalid = { ...cfg, sonar: { ...cfg.sonar, verifyProjectKey: PROJECT } };
  await assert.rejects(
    reanalyze({ repoDir: "unused", finding: FINDING, branch: "fix/F1", commit: "abc" }, invalid, { git: () => assert.fail() }),
    (e: unknown) => e instanceof SonarError && e.kind === "not_configured" && /must differ/.test(e.message),
  );
  assert.throws(() => scannerArgs(invalid.sonar, { branch: "fix/F1", baseDir: "", workDir: "" }), /must differ/);
  assert.throws(() => parseReportTask("ceTaskId=T42\nprojectKey=other", "verify"), /different verify project/);
});

test("scratch refuses wrong or missing task, project, analysis or revision before reading issues", async () => {
  const { repo, commit } = makeRepo();
  const input = { repoDir: repo, finding: FINDING, branch: "fix/F1", commit };
  for (const http of [
    ...[{ id: "other" }, { id: null }, { componentKey: PROJECT }, { analysisId: null }, { analysisId: " " }].map((fields) =>
      scratchHttp(commit).on("GET", "/api/ce/task", { json: { task: { ...task, ...fields } } }),
    ),
    ...[[], [{ key: "other", revision: commit }], [{ key: "A42" }], [{ key: "A42", revision: "wrong" }]].map((analyses) =>
      scratchHttp(commit).on("GET", latestPath, { json: { analyses } }),
    ),
  ]) {
    await assert.rejects(reanalyze(input, scratch, { fetch: http.fetch, run: fakeScanner() }),
      (e: unknown) => e instanceof SonarError && e.kind === "task_failed");
    assert.equal(http.callsTo("/api/issues/search").length, 0);
  }
});

test("a scratch queue holds through the final check, releases on interference and does not block other projects", async () => {
  const { repo, commit } = makeRepo();
  const input = { repoDir: repo, finding: FINDING, branch: "fix/F1", commit };
  let release!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  let notify!: () => void;
  const checking = new Promise<void>((resolve) => { notify = resolve; });
  let reads = 0;
  const firstHttp = scratchHttp(commit).on("GET", latestPath, async () => {
    if (++reads === 1) return { json: { analyses: [{ key: "A42", revision: commit }] } };
    notify();
    await paused;
    return { json: { analyses: [{ key: "foreign" }] } };
  });
  const first = reanalyze(input, scratch, { fetch: firstHttp.fetch, run: fakeScanner() });
  await checking;
  const calls: ScanCall[] = [];
  const second = reanalyze(input, scratch, { fetch: scratchHttp(commit).fetch, run: fakeScanner({}, calls) });
  const other = { ...scratch, sonar: { ...scratch.sonar, verifyProjectKey: "independent" } };
  const otherHttp = scratchHttp(commit).on("GET", "/api/ce/task", { json: { task: { ...task, componentKey: "independent" } } });
  await reanalyze(input, other, { fetch: otherHttp.fetch, run: fakeScanner() });
  assert.equal(calls.length, 0);
  release();
  await assert.rejects(first, /cannot confirm latest analysis/);
  await second;
  assert.equal(calls.length, 1);
});

test("a failed gate resets the scratch baseline to the code before the fix, without changing the verdict", async () => {
  const { repo, commit } = makeRepo();
  const input = { repoDir: repo, finding: FINDING, branch: "fix/F1", commit };
  const gate = (status: string) => ({ json: { projectStatus: { status, conditions: [] } } });
  const run = async (status: string, scanner: (calls: ScanCall[]) => RunCommand) => {
    const calls: ScanCall[] = [];
    const http = scratchHttp(commit).on("GET", "/api/qualitygates/project_status", gate(status));
    const evidence = await reanalyze(input, scratch, { fetch: http.fetch, run: scanner(calls), sleep: async () => {} });
    assert.equal(git(repo, "worktree", "list").split("\n").length, 1, "every checkout is removed");
    return { calls, evidence };
  };

  const ok = await run("OK", (c) => fakeScanner({}, c));
  assert.equal(ok.calls.length, 1, "a passing fix needs no reset");

  const bad = await run("ERROR", (c) => fakeScanner({}, c));
  assert.equal(bad.evidence.quality_gate, "ERROR");
  assert.equal(bad.evidence.commit, commit);
  assert.equal(bad.calls.length, 2);
  assert.equal(arg(bad.calls[0]!.args, "sonar.projectVersion"), undefined);
  assert.equal(arg(bad.calls[1]!.args, "sonar.projectVersion"), `nightwatch-baseline-${commit.slice(0, 12)}`);
  assert.equal(arg(bad.calls[1]!.args, "sonar.projectKey"), "verify");
  assert.equal(bad.calls[1]!.fileAtScan, "const x = 1;\nexec(userInput);\n", "the code before the fix");

  const failedReset = await run("ERROR", (c) => (cmd, args, o) => fakeScanner(c.length === 0 ? {} : { code: 2 }, c)(cmd, args, o));
  assert.equal(failedReset.calls.length, 2);
  assert.equal(failedReset.evidence.quality_gate, "ERROR", "a failed reset keeps the original verdict");
});

test("reanalyze reports a finding Sonar still flags and a failing gate", async () => {
  const { repo, commit } = makeRepo();
  const branchIssues = [{ key: "N", rule: FINDING.rule, component: `${PROJECT}:src/greet.js`, line: 2, type: "VULNERABILITY", status: "OPEN", message: "m" }];
  const e = await reanalyze({ repoDir: repo, finding: FINDING, branch: "fix/F1", commit }, cfg, {
    fetch: fakeSonar({ branchIssues, gate: "ERROR" }).fetch,
    run: fakeScanner(),
    tmpRoot: tmp("nw-scan-tmp-"),
  });
  assert.equal(e.original_still_present?.key, "N");
  assert.equal(e.quality_gate, "ERROR");
});

test("reanalyze refuses a branch that moved after testing, before running the scanner", async () => {
  const { repo, commit } = makeRepo();
  git(repo, "switch", "-q", "fix/F1");
  writeFileSync(join(repo, "late.txt"), "x");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "late change");
  git(repo, "switch", "-q", "main");
  const calls: ScanCall[] = [];
  await assert.rejects(
    reanalyze({ repoDir: repo, finding: FINDING, branch: "fix/F1", commit }, cfg, { fetch: fakeSonar().fetch, run: fakeScanner({}, calls) }),
    (e: unknown) => e instanceof SonarError && e.kind === "integrity" && /moved to/.test(e.message),
  );
  assert.equal(calls.length, 0);
});

test("reanalyze refuses the wrong branch name and a missing configuration", async () => {
  const { repo, commit } = makeRepo();
  await assert.rejects(
    reanalyze({ repoDir: repo, finding: FINDING, branch: "main", commit }, cfg, { run: fakeScanner() }),
    (e: unknown) => e instanceof SonarError && e.kind === "integrity" && /is not 'fix\/F1'/.test(e.message),
  );
  await assert.rejects(
    reanalyze({ repoDir: repo, finding: FINDING, branch: "fix/F1", commit }, loadAuditConfig({ SONAR_PROJECT_KEY: "p" }), { run: fakeScanner() }),
    (e: unknown) => e instanceof SonarError && e.kind === "not_configured" && /SONAR_TOKEN/.test(e.message),
  );
});

test("a failing scanner is reported without the token and still cleans up", async () => {
  const { repo, commit } = makeRepo();
  const root = tmp("nw-scan-tmp-");
  await assert.rejects(
    reanalyze({ repoDir: repo, finding: FINDING, branch: "fix/F1", commit }, cfg, {
      fetch: fakeSonar().fetch,
      run: fakeScanner({ code: 2, output: `ERROR: Not authorized with ${TOKEN}` }),
      tmpRoot: root,
    }),
    (e: unknown) => e instanceof SonarError && e.kind === "scan_failed" && /exited 2/.test(e.message) && !e.message.includes(TOKEN),
  );
  await assert.rejects(
    reanalyze({ repoDir: repo, finding: FINDING, branch: "fix/F1", commit }, cfg, { fetch: fakeSonar().fetch, run: fakeScanner({ timedOut: true, code: null }), tmpRoot: root }),
    (e: unknown) => e instanceof SonarError && e.kind === "timeout",
  );
  assert.deepEqual(readdirSync(root), []);
  assert.equal(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

test("a failed SonarQube analysis task fails the re-analysis", async () => {
  const { repo, commit } = makeRepo();
  await assert.rejects(
    reanalyze({ repoDir: repo, finding: FINDING, branch: "fix/F1", commit }, cfg, { fetch: fakeSonar({ task: "FAILED" }).fetch, run: fakeScanner(), tmpRoot: tmp("nw-scan-tmp-") }),
    (e: unknown) => e instanceof SonarError && e.kind === "task_failed",
  );
});

test("resolveExecutable finds programs in absolute PATH entries only", () => {
  const abs = tmp("nw-scan-bin-");
  const win = process.platform === "win32";
  const file = win ? "tool.exe" : "tool";
  writeFileSync(join(abs, file), "");
  const sep = win ? ";" : ":";
  assert.equal(resolveExecutable("tool", { PATH: `${abs}` }), join(abs, file));
  assert.equal(resolveExecutable("missing", { PATH: abs }), null);
  // A relative entry is never searched, even when the program is there.
  const prev = process.cwd();
  process.chdir(abs);
  try {
    assert.equal(resolveExecutable("tool", { PATH: `.${sep}${sep}relative` }), null);
  } finally {
    process.chdir(prev);
  }
  assert.ok(resolveExecutable("git"), "git is on PATH for these tests");
});

test("defaultRunCommand runs a program and returns its exit code and output", async () => {
  const dir = tmp("nw-scan-run-");
  const r = await defaultRunCommand(process.execPath, ["-e", "console.log('scan ' + process.env.NW_PROBE); process.exit(3)"], {
    cwd: dir,
    env: { ...process.env, NW_PROBE: "ok" },
    timeoutMs: 30_000,
  });
  assert.equal(r.code, 3);
  assert.match(r.output, /scan ok/);
  assert.equal(r.timedOut, false);
  assert.ok(existsSync(dir));
});

test("defaultRunCommand kills a program that outlives its timeout", async () => {
  const r = await defaultRunCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd: tmp("nw-scan-run-"), env: process.env, timeoutMs: 300 });
  assert.equal(r.timedOut, true);
});

test("on Windows, arguments cmd.exe could expand are refused", { skip: process.platform !== "win32" }, async () => {
  const r = await defaultRunCommand(process.execPath, ["-e", "1", "%PATH%"], { cwd: tmp("nw-scan-run-"), env: process.env, timeoutMs: 5_000 });
  assert.match(r.spawnError ?? "", /cmd\.exe/);
});
