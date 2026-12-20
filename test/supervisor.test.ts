import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildReport, renderMarkdown } from "../src/audit/reporter.ts";
import { SAFE_PATH } from "../src/paths.ts";
import { RUN_LOG_FIELDS } from "../src/runlog.ts";
import { backoffDelay, describeExit, optionValue, Supervisor } from "../src/supervisor.ts";

const CHILD = "test/fixtures/supervisor-child.mjs";
// Made up at run time so no secret-looking literal sits in the source.
const SECRET = `fake-${randomUUID()}`;
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tmp(): { dir: string; state: string; runs: string; heartbeat: string } {
  const dir = mkdtempSync(join(tmpdir(), "nw-sup-"));
  dirs.push(dir);
  return { dir, state: join(dir, "state"), runs: join(dir, "runs"), heartbeat: join(dir, "hb", "heartbeat.json") };
}

async function waitFor<T>(what: string, fn: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const starts = (dir: string) =>
  lines(join(dir, "starts.jsonl"))
    .map((l) => JSON.parse(l) as { pid?: number; run_id?: string; deadline?: string; heartbeat?: string; path?: string; term?: number })
    .filter((s) => s.pid !== undefined);
const logEntries = (runs: string, runId: string) => lines(join(runs, `${runId}.jsonl`)).map((l) => JSON.parse(l) as Record<string, unknown>);

function supervisor(t: ReturnType<typeof tmp>, mode: string, extra: Partial<ConstructorParameters<typeof Supervisor>[0]> = {}, childExtra: string[] = []) {
  return new Supervisor({
    script: CHILD,
    childArgs: ["--dir", t.dir, "--mode", mode, "--state", t.state, "--runs", t.runs, "--run-id", "sup-test", ...childExtra],
    heartbeatFile: t.heartbeat,
    caffeinate: false,
    checkMs: 100,
    stopTimeoutMs: 2_000,
    env: { ...process.env, GITHUB_TOKEN: SECRET },
    ...extra,
  });
}

test("helpers: option values, backoff and exit text", () => {
  assert.equal(optionValue(["--state", "a", "--runs=b"], "state"), "a");
  assert.equal(optionValue(["--state", "a", "--runs=b"], "runs"), "b");
  assert.equal(optionValue(["--loop", "--", "--state", "x"], "state"), undefined);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => backoffDelay(n, 1_000, 30_000)), [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  assert.equal(backoffDelay(0, 1_000, 30_000), 1_000);
  assert.equal(describeExit(1, null), "exit code 1");
  assert.equal(describeExit(null, "SIGKILL"), "signal SIGKILL");
});

test("unsafe run ids and folders outside the allowed roots are refused", () => {
  const t = tmp();
  assert.throws(() => new Supervisor({ script: CHILD, childArgs: ["--state", t.state, "--runs", t.runs], runId: "../x", caffeinate: false }), /not a safe id/);
  assert.throws(() => new Supervisor({ script: CHILD, childArgs: ["--state", "/etc/nw", "--runs", t.runs], caffeinate: false }), /outside the allowed folders/);
  assert.throws(() => new Supervisor({ script: CHILD, childArgs: ["--state", t.state, "--runs", t.runs, "--run-id", "a"], runId: "b", caffeinate: false }), /differs/);
  assert.throws(() => new Supervisor({ script: CHILD, childArgs: ["--state", t.state, "--runs", t.runs], watchdogMs: 0, caffeinate: false }), /positive integer/);
});

test("state, runs and heartbeat resolve like the runner: its flag, then NIGHTWATCH_* variables, then its defaults", () => {
  const t = tmp();
  const bare = new Supervisor({ script: CHILD, env: {}, caffeinate: false });
  assert.equal(bare.stateDir, join(process.cwd(), ".nightwatch/state"));
  assert.equal(bare.runsDir, join(process.cwd(), "runs"));
  assert.equal(bare.heartbeatFile, join(process.cwd(), ".night-shift/heartbeat.json"));
  const fromEnv = new Supervisor({ script: CHILD, env: { NIGHTWATCH_STATE_DIR: t.state, NIGHTWATCH_RUNS_DIR: t.runs }, caffeinate: false });
  assert.equal(fromEnv.stateDir, t.state);
  assert.equal(fromEnv.runsDir, t.runs);
  const fromFlags = new Supervisor({
    script: CHILD,
    childArgs: ["--state", t.state, "--runs", t.runs, "--heartbeat", t.heartbeat],
    env: { NIGHTWATCH_STATE_DIR: "/etc/ignored", NIGHTWATCH_RUNS_DIR: "/etc/ignored" },
    caffeinate: false,
  });
  assert.equal(fromFlags.stateDir, t.state);
  assert.equal(fromFlags.runsDir, t.runs);
  assert.equal(fromFlags.heartbeatFile, t.heartbeat);
});

test("conflicting heartbeat flags are rejected before launch", () => {
  const t = tmp();
  assert.throws(() => supervisor(t, "beat", {}, ["--heartbeat", join(t.dir, "other.json")]), /--heartbeat differs/);
});

test("bounded loop shares one cutoff across supervisor restarts and finishes without a crash", { timeout: 4000 }, async () => {
  const t = tmp();
  const args = ["--loop", "--max-hours=0.0004"];
  const first = supervisor(t, "beat", {}, args);
  void first.start();
  try {
    await waitFor("runner", () => starts(t.dir)[0]);
    assert.equal(starts(t.dir)[0].deadline, String(first.state.deadline_ms));
  } finally {
    await first.stop();
  }
  const again = supervisor(t, "beat", {}, ["--loop", "--max-hours", "8"]);
  assert.equal(again.state.deadline_ms, first.state.deadline_ms);
  await again.start();
  assert.equal(again.state.starts, 2);
  assert.equal(again.childPid, null);
  const expired = supervisor(t, "beat", {}, args);
  await expired.start();
  assert.equal(expired.state.starts, 2);
  assert.ok(!logEntries(t.runs, expired.runId).some((e) => e.action === "crash"));
});

test("stop cleans up a descendant even when its group leader exits cleanly", async () => {
  const t = tmp();
  const sup = supervisor(t, "descendant");
  const file = join(t.dir, "worker.pid");
  void sup.start();
  try {
    await waitFor("descendant", () => existsSync(file));
  } finally {
    await sup.stop();
  }
  const pid = Number(readFileSync(file, "utf8"));
  await waitFor("descendant to exit", () => {
    try { process.kill(pid, 0); return false; }
    catch (err) { return (err as NodeJS.ErrnoException).code === "ESRCH"; }
  }, 1500);
});

test("a crashed runner is restarted within 5 s, with run id, heartbeat file and a fixed PATH", async () => {
  const t = tmp();
  const sup = supervisor(t, "crash", {}, ["--after", "200"]);
  void sup.start();
  try {
    await waitFor("second start", () => starts(t.dir).length >= 2);
    const log = logEntries(t.runs, "sup-test");
    const crash = log.find((e) => e.action === "crash");
    const restart = log.find((e) => e.action === "restart");
    assert.ok(crash && restart);
    assert.equal(crash.result, "crash: exit code 1");
    assert.ok(Date.parse(String(restart.ts)) - Date.parse(String(crash.ts)) <= 5_000);
    const s = starts(t.dir)[0];
    assert.equal(s.run_id, "sup-test");
    assert.equal(s.heartbeat, t.heartbeat);
    assert.equal(s.path, SAFE_PATH);
  } finally {
    await sup.stop();
  }
});

test("kill -9 restarts the runner and the restarts counter survives a supervisor restart", async () => {
  const t = tmp();
  const sup = supervisor(t, "beat");
  void sup.start();
  const first = await waitFor("first start", () => starts(t.dir)[0]?.pid);
  process.kill(first, "SIGKILL");
  const second = await waitFor("restart 1", () => starts(t.dir)[1]?.pid);
  assert.equal(sup.state.restarts, 1);
  process.kill(second, "SIGKILL");
  await waitFor("restart 2", () => starts(t.dir)[2]?.pid);
  assert.equal(sup.state.restarts, 2);
  await sup.stop();
  const saved = JSON.parse(readFileSync(join(t.state, "supervisor.json"), "utf8")) as { restarts: number; child_pid: number | null; run_id: string };
  assert.deepEqual([saved.restarts, saved.child_pid, saved.run_id], [2, null, "sup-test"]);

  // A new supervisor process for the same run (launchd, reboot) keeps counting.
  const again = supervisor(t, "beat");
  void again.start();
  await waitFor("fourth start", () => starts(t.dir)[3]?.pid);
  assert.equal(again.state.restarts, 3);
  await again.stop();

  const log = logEntries(t.runs, "sup-test");
  for (const e of log) {
    assert.deepEqual(Object.keys(e), [...RUN_LOG_FIELDS]);
    assert.equal(e.agent, "system");
    assert.equal(e.run_id, "sup-test");
  }
  assert.ok(log.some((e) => e.action === "crash" && e.result === "crash: signal SIGKILL"));
  assert.deepEqual(log.filter((e) => e.action === "restart").map((e) => e.result), ["restart 1", "restart 2", "restart 3"]);
  const human = readFileSync(join(t.runs, "night-shift.log"), "utf8");
  assert.match(human, /^\d\d:\d\d system process stopped \(signal SIGKILL\)$/m);
  assert.match(human, /^\d\d:\d\d system restarted \(restart 2\)$/m);
  assert.ok(!human.includes(SECRET) && !readFileSync(join(t.runs, "sup-test.jsonl"), "utf8").includes(SECRET));
});

test("the watchdog SIGKILLs a hung runner with a stale heartbeat and restarts it", async () => {
  const t = tmp();
  const sup = supervisor(t, "hang", { watchdogMs: 500 });
  void sup.start();
  try {
    const first = await waitFor("first start", () => starts(t.dir)[0]?.pid);
    await waitFor("restart after watchdog", () => starts(t.dir).length >= 2);
    const log = logEntries(t.runs, "sup-test");
    const kill = log.find((e) => e.action === "watchdog kill");
    assert.ok(kill);
    assert.match(String(kill.result), new RegExp(`SIGKILL pid ${first}$`));
    assert.ok(log.some((e) => e.action === "crash" && e.result === "watchdog: signal SIGKILL"));
    assert.throws(() => process.kill(first, 0));
  } finally {
    await sup.stop();
  }
});

test("a healthy heartbeat keeps the watchdog quiet", async () => {
  const t = tmp();
  const sup = supervisor(t, "beat", { watchdogMs: 400 });
  void sup.start();
  await waitFor("first start", () => starts(t.dir)[0]?.pid);
  await new Promise((r) => setTimeout(r, 1_200));
  await sup.stop();
  assert.equal(starts(t.dir).length, 1);
  assert.ok(!logEntries(t.runs, "sup-test").some((e) => e.action === "watchdog kill"));
});

test("a finding in flight at more than N crashes in a row goes to needs_human and the run goes on", async () => {
  const t = tmp();
  const sup = supervisor(t, "inflight", { crashLoopLimit: 3, restartDelayMs: 50, maxBackoffMs: 100 }, ["--after", "100", "--finding", "loop-1"]);
  void sup.start();
  try {
    const state = await waitFor("needs_human", () => {
      const f = join(t.state, "loop-1.state.json");
      const s = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { status: string; last_error: string }) : null;
      return s?.status === "needs_human" ? s : undefined;
    });
    assert.equal(state.last_error, "crash loop: 4 restarts");
    // The next runner sees needs_human and keeps going.
    await waitFor("healthy runner", () => starts(t.dir).length >= 5);
    const entry = logEntries(t.runs, "sup-test").find((e) => e.action === "crash loop");
    assert.ok(entry);
    assert.equal(entry.finding_id, "loop-1");
    assert.equal(entry.result, "needs_human: crash loop: 4 restarts");
    assert.deepEqual(sup.state.crash_streak, {});
  } finally {
    await sup.stop();
  }
});

test("a missing caffeinate is skipped with a log line", async () => {
  const t = tmp();
  const sup = supervisor(t, "beat", { caffeinate: join(t.dir, "no-caffeinate") });
  void sup.start();
  await waitFor("first start", () => starts(t.dir)[0]?.pid);
  await sup.stop();
  assert.ok(logEntries(t.runs, "sup-test").some((e) => e.action === "keep awake" && String(e.result).startsWith("skipped")));
});

test("CLI: SIGHUP is ignored; SIGTERM stops the runner cleanly with no restart", async () => {
  const t = tmp();
  const cli = spawn(
    process.execPath,
    ["scripts/supervisor.ts", "--no-caffeinate", "--script", CHILD, "--heartbeat", t.heartbeat, "--check-ms", "100", "--", "--dir", t.dir, "--mode", "beat", "--state", t.state, "--runs", t.runs, "--run-id", "cli-test"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  cli.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
  const exited = new Promise<number | null>((resolve) => cli.on("exit", (code) => resolve(code)));
  const pid = await waitFor("runner start", () => starts(t.dir)[0]?.pid);
  cli.kill("SIGHUP");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(cli.exitCode, null, stderr);
  process.kill(pid, 0);
  cli.kill("SIGTERM");
  assert.equal(await exited, 0, stderr);
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(starts(t.dir).length, 1);
  assert.ok(lines(join(t.dir, "starts.jsonl")).some((l) => l.includes(`"term":${pid}`)));
  const actions = logEntries(t.runs, "cli-test").map((e) => e.action);
  assert.deepEqual(actions, ["start", "process start", "stop", "process stop", "stopped"]);
  const saved = JSON.parse(readFileSync(join(t.state, "supervisor.json"), "utf8")) as { restarts: number; child_pid: number | null };
  assert.deepEqual([saved.restarts, saved.child_pid], [0, null]);
});

test("the Morning Report shows the supervisor's restarts as process restarts survived", async () => {
  const t = tmp();
  const sup = supervisor(t, "beat");
  void sup.start();
  const first = await waitFor("first start", () => starts(t.dir)[0]?.pid);
  process.kill(first, "SIGKILL");
  await waitFor("restart 1", () => starts(t.dir)[1]?.pid);
  await sup.stop();
  const r = buildReport({ stateDir: t.state, runsDir: t.runs, runId: "sup-test", root: tmpdir() });
  assert.equal(r.process_restarts, 1);
  assert.match(renderMarkdown(r), /^- Process restarts survived \(supervisor\): 1$/m);
});

test("CLI: bad options exit 2 with usage", async () => {
  const cli = spawn(process.execPath, ["scripts/supervisor.ts", "--bogus"], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  cli.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
  const code = await new Promise<number | null>((resolve) => cli.on("exit", resolve));
  assert.equal(code, 2);
  assert.match(stderr, /usage: npm run supervise/);
});
