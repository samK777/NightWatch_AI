// Continuous mode (src/loop.ts) and the runner's --loop: polling, heartbeat, error isolation, signals, redaction.
// Stand-ins only: no Docker, Tirion, SonarQube, GitHub or network.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadAuditConfig } from "../src/audit/config.ts";
import type { FindingRecord } from "../src/contracts.ts";
import { Heartbeat, isEligible, resolveHeartbeatPath, runLoop, sleepUnlessAborted } from "../src/loop.ts";
import type { OmegaOptions, OmegaSummary } from "../src/omega.ts";
import { runOmega } from "../src/omega.ts";
import { finding, standIns } from "./fixtures/omega-standins.ts";
import type { Behaviour } from "./fixtures/omega-standins.ts";

const SECRET = "sqa_loop_secret_token_value_9";
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "nw-loop-"));
  dirs.push(d);
  return d;
};

const lines = (path: string): Record<string, unknown>[] =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];

function omegaOpts(root: string, b: Behaviour = {}): OmegaOptions {
  const s = standIns(b);
  const cfg = loadAuditConfig({ SONAR_TOKEN: SECRET, SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p", NIGHTWATCH_PROPOSALS_DIR: join(root, "proposals") });
  return {
    stateDir: join(root, "state"),
    runsDir: join(root, "runs"),
    runId: "loop-1",
    env: { SONAR_TOKEN: SECRET },
    remediation: { deps: s.remediation },
    audit: { repoDir: root, config: cfg, deps: s.audit },
    pr: { config: cfg, deps: { git: () => `abc123${"1".padStart(34, "0")}` } },
  };
}

/** Aborts after `polls` polls have finished. */
function stopAfter(polls: number) {
  const ctrl = new AbortController();
  let n = 0;
  return {
    signal: ctrl.signal,
    counted<T>(fn: () => Promise<T>): () => Promise<T> {
      return async () => {
        try {
          return await fn();
        } finally {
          if (++n >= polls) ctrl.abort();
        }
      };
    },
  };
}

const emptySummary = (): OmegaSummary => ({
  run_id: "loop-1",
  outcomes: [],
  counts: { ready_for_pr: 0, pr_opened: 0, needs_human: 0, skipped: 0, discarded: 0, failed: 0, invalid: 0, duplicate: 0 },
  report: null,
  report_error: null,
});

test("an empty queue never ends the loop: it keeps polling (and working, which rewrites the report) until stopped", async () => {
  const root = tmp();
  const stop = stopAfter(4);
  let worked = 0;
  const said: string[] = [];
  const r = await runLoop({
    runId: "loop-1",
    stateDir: join(root, "state"),
    runsDir: join(root, "runs"),
    pollIntervalMs: 5,
    poll: async () => [],
    work: stop.counted(async () => {
      worked++;
      return emptySummary();
    }) as unknown as (f: FindingRecord[]) => Promise<OmegaSummary>,
    finalReport: () => said.push("final report"),
    signal: stop.signal,
    say: (l) => said.push(l),
  });
  assert.equal(r.polls, 4);
  assert.equal(worked, 4, "work (runOmega, which rewrites the Morning Report) runs on every poll, also with nothing eligible");
  assert.equal(r.errors, 0);
  assert.equal(r.stopped_by, "signal");
  assert.ok(said.includes("final report"));
  const actions = lines(join(root, "runs", "loop-1.jsonl")).map((l) => l.action);
  assert.equal(actions.filter((a) => a === "poll").length, 4);
  assert.equal(actions.at(-1), "loop stop");
});

test("a poll that throws and a finding that throws are logged; the loop keeps going and terminal findings are skipped", async () => {
  const root = tmp();
  // BAD's fixer throws on every try; H goes to a human (terminal); A is fixed and gets a (local) PR (terminal).
  const opts = omegaOpts(root, { fix: (k) => (k === "BAD" ? "throw" : "ok"), validate: (k) => (k === "H" ? "needs_human" : "confirmed") });
  const stop = stopAfter(4);
  let pollNo = 0;
  const seen: string[][] = [];
  const r = await runLoop({
    runId: "loop-1",
    stateDir: opts.stateDir,
    runsDir: opts.runsDir as string,
    pollIntervalMs: 5,
    poll: stop.counted(async () => {
      pollNo++;
      if (pollNo === 2) throw new Error(`sonar down, token ${SECRET}`);
      return ["H", "BAD", "A"].map(finding);
    }),
    work: async (fs) => {
      seen.push(fs.map((f) => f.key));
      return runOmega(fs, opts);
    },
    signal: stop.signal,
    env: { SONAR_TOKEN: SECRET },
  });
  assert.equal(r.polls, 4, "abort during poll 4 prevents a third work step");
  assert.equal(r.errors, 1, "the failed poll is counted, not fatal");
  assert.equal(seen.length, 2, "polls 1 and 3 reached the work step; poll 2 threw");
  assert.deepEqual(seen[0], ["H", "BAD", "A"]);
  assert.ok(!seen[1]?.includes("H") && !seen[1]?.includes("A"), `terminal findings are not worked again: ${JSON.stringify(seen[1])}`);
  assert.equal(isEligible(opts.stateDir, "A"), false);
  assert.equal(isEligible(opts.stateDir, "H"), false);
  assert.equal(isEligible(opts.stateDir, "new-one"), true);
  const log = readFileSync(join(root, "runs", "loop-1.jsonl"), "utf8");
  assert.match(log, /"action":"poll error"/);
  assert.ok(!log.includes(SECRET), "the token in the poll error is redacted");
  assert.ok(!readFileSync(join(root, "runs", "night-shift.log"), "utf8").includes(SECRET));
});

test("shutdown during remediation starts neither audit nor the next queued finding", async () => {
  let stopping = false;
  const opts = omegaOpts(tmp(), { fix: () => { stopping = true; return "ok"; } });
  const sum = await runOmega([finding("A"), finding("B")], { ...opts, shouldStop: () => stopping });
  assert.deepEqual(sum.outcomes, [], "deferred work is not a failure");
  assert.equal(JSON.parse(readFileSync(join(opts.stateDir, "A.state.json"), "utf8")).status, "auditing");
  assert.equal(existsSync(join(opts.stateDir, "A.audit.json")), false);
  assert.equal(existsSync(join(opts.stateDir, "B.state.json")), false);
  assert.equal(isEligible(opts.stateDir, "A"), true);
});

test("--max-hours stops the loop at the deadline, not earlier, and the queue being empty does not matter", async () => {
  const root = tmp();
  let t = Date.parse("2026-12-20T00:00:00Z");
  let worked = 0;
  const r = await runLoop({
    runId: "loop-1",
    stateDir: join(root, "state"),
    runsDir: join(root, "runs"),
    pollIntervalMs: 1,
    maxHours: 1,
    now: () => new Date(t),
    poll: async () => {
      t += 15 * 60_000; // every poll takes 15 minutes of fake time
      return [];
    },
    work: async () => { worked++; return emptySummary(); },
  });
  assert.equal(worked, 3, "poll 4 returned at the cutoff");
  assert.equal(r.stopped_by, "max-hours");
  assert.equal(r.polls, 4);
});

test("heartbeat: the file holds {ts, pid, run_id} and is rewritten on the timer; run-log heartbeat lines are spaced out", async () => {
  const root = tmp();
  // The timer: beats keep coming on their own.
  const timed = new Heartbeat({ path: join(root, "hb", "timed.json"), runId: "loop-1", runsDir: join(root, "runs-timed"), intervalMs: 10 });
  timed.start();
  const first = JSON.parse(readFileSync(timed.path, "utf8")) as { ts: string; pid: number; run_id: string };
  assert.deepEqual(Object.keys(first).sort(), ["pid", "run_id", "ts"]);
  assert.equal(first.pid, process.pid);
  assert.equal(first.run_id, "loop-1");
  const until = Date.now() + 5_000;
  while (timed.beats < 3 && Date.now() < until) await sleepUnlessAborted(10);
  timed.stop();
  assert.ok(timed.beats >= 3, `beats: ${timed.beats}`);
  const later = JSON.parse(readFileSync(timed.path, "utf8")) as { ts: string };
  assert.ok(later.ts > first.ts, "the timestamp moves");

  // The spacing, on a fake clock: a beat every 10 ms, a run-log line at most every 40 ms.
  let t = Date.parse("2026-12-20T00:00:00Z");
  const hb = new Heartbeat({ path: join(root, "hb", "heartbeat.json"), runId: "loop-1", runsDir: join(root, "runs"), intervalMs: 10, logEveryMs: 40, now: () => new Date(t), env: { SONAR_TOKEN: SECRET } });
  for (let i = 0; i < 10; i++, t += 10) hb.beat();
  assert.equal(hb.beats, 10);
  assert.equal(JSON.parse(readFileSync(hb.path, "utf8")).ts, new Date(t - 10).toISOString(), "the file always has the latest beat");
  const beats = lines(join(root, "runs", "loop-1.jsonl")).filter((l) => l.action === "heartbeat");
  assert.equal(beats.length, 3, "run-log lines at 0, 40 and 80 ms only");
  for (const b of beats) {
    assert.equal(b.agent, "system");
    assert.equal(b.run_id, "loop-1");
  }
  assert.ok(!existsSync(`${hb.path}.tmp`));
  assert.throws(() => resolveHeartbeatPath("/etc/nw/heartbeat.json"), /outside the allowed folders/);
});

test("heartbeat logging leaves headroom for timer drift and a missed tick", () => {
  const root = tmp();
  let t = Date.parse("2026-12-20T00:00:00Z");
  const hb = new Heartbeat({ path: join(root, "beat.json"), runId: "drift", runsDir: root, now: () => new Date(t) });
  for (let i = 0; i < 60; i++) {
    if (i % 7 !== 0) hb.beat();
    t += 30_005;
  }
  const times = lines(join(root, "drift.jsonl")).map(row => Date.parse(String(row.ts)));
  assert.ok(times.length >= 6);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] < 300_000);
});

/** A fake NightWatch cwd with a target clone and a fake scanner on PATH: settings pass, nothing real runs. */
function world() {
  const cwd = tmp();
  const target = tmp();
  mkdirSync(join(target, ".git"));
  const bin = tmp();
  writeFileSync(join(bin, "sonar-scanner-npm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "sonar-scanner-npm"), 0o755);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    // The target clone lives in this process's temp folder; the child must agree on where that is.
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    NIGHTWATCH_TARGET_REPO: target,
    NIGHTWATCH_SANDBOX_IMAGE: "target-deps",
    // This empty-queue fixture must never send its synthetic token to the live cloud preflight.
    SONAR_HOST_URL: "https://sonar.example.com",
    NIGHTWATCH_TIRION_BIN: process.execPath,
    SONAR_TOKEN: SECRET,
    SONAR_ORGANIZATION: "org",
    SONAR_PROJECT_KEY: "org_proj",
    NW_RUN_ID: "night-loop",
    // Never the real Desktop of whoever runs the tests.
    NIGHTWATCH_DESKTOP_DIR: cwd,
    NW_HEARTBEAT_FILE: join(cwd, ".night-shift", "heartbeat.json"),
  };
  return { cwd, env };
}

test("CLI --loop: keeps polling an empty findings file with a heartbeat; SIGTERM writes the report and exits 0; no secret printed", async () => {
  const { cwd, env } = world();
  const file = join(cwd, "findings.json");
  writeFileSync(file, "[]");
  const child = spawn(process.execPath, [resolve("scripts/night-shift.ts"), "--findings", file, "--loop", "--poll-interval-ms", "50", "--dotenv", join(cwd, "none.env")], { cwd, env });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  const hbPath = join(cwd, ".night-shift", "heartbeat.json");
  const deadline = Date.now() + 15_000;
  while ((out.match(/# poll done/g) ?? []).length < 3 && Date.now() < deadline) await sleepUnlessAborted(50);
  child.kill("SIGTERM");
  const code = await exited;
  assert.equal(code, 0, err);
  assert.ok((out.match(/# poll done/g) ?? []).length >= 3, `polled several times on an empty queue:\n${out}`);
  assert.match(out, /SIGTERM: stopping/);
  assert.match(out, /Morning Report: .*night-loop\.md/);
  assert.ok(existsSync(join(cwd, "reports", "night-loop.md")), "report written on SIGTERM");
  const pdf = readFileSync(join(cwd, "NightWatch Report night-loop.pdf"));
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.deepEqual(pdf, readFileSync(join(cwd, "reports", "night-loop.pdf")));
  assert.equal(readFileSync(join(cwd, "NightWatch Report night-loop.md"), "utf8"), readFileSync(join(cwd, "reports", "night-loop.md"), "utf8"));
  const hb = JSON.parse(readFileSync(hbPath, "utf8")) as { run_id: string; pid: number };
  assert.equal(hb.run_id, "night-loop", "run id from NW_RUN_ID, heartbeat path from NW_HEARTBEAT_FILE");
  assert.equal(hb.pid, child.pid);
  const runLog = readFileSync(join(cwd, "runs", "night-loop.jsonl"), "utf8");
  assert.match(runLog, /"action":"heartbeat"/);
  for (const text of [out, err, runLog, readFileSync(join(cwd, "runs", "night-shift.log"), "utf8")]) assert.ok(!text.includes(SECRET), "no secret in any output");
});
