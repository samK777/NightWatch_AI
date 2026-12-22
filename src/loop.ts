/**
 * Continuous mode for an unattended night: poll for findings, work the eligible ones through Omega, sleep, repeat,
 * until a stop signal or --max-hours. It never exits because the queue is empty.
 *
 *  - Each poll re-reads the source (live SonarCloud or the findings file). Findings whose saved state is terminal
 *    (pr_opened, needs_human, skipped, or discarded with no attempts left) are skipped; new, in-flight and
 *    discarded-with-attempts-left findings go to runOmega, which runs, resumes or retries them.
 *  - A poll or work step that throws is logged and the loop goes on to the next poll.
 *  - The Morning Report is rewritten by runOmega after every finding and at the end of every poll (also when the
 *    eligible list is empty), and once more when the loop stops.
 *  - Heartbeat: every heartbeatIntervalMs (<= 60 s) the file gets {ts, pid, run_id} (temp file, fsync, rename), and
 *    at least every heartbeatLogMs (<= 5 min) a "heartbeat" line (agent "system") goes to runs/<run_id>.jsonl.
 *    A supervisor watches the file and restarts the runner when it goes stale.
 */
import { dirname, basename } from "node:path";
import type { FindingRecord } from "./contracts.ts";
import type { OmegaSummary } from "./omega.ts";
import { chooseRoute } from "./omega.ts";
import { resolveAllowedDir, resolveInside } from "./paths.ts";
import { readFindingState, readSavedCheckpoint, writeJsonAtomic } from "./remediation.ts";
import { RunLog } from "./runlog.ts";

export const MAX_HEARTBEAT_INTERVAL_MS = 60_000;
// Leave room for timer drift, a missed tick and synchronous operations below the five-minute limit.
export const MAX_HEARTBEAT_LOG_MS = 180_000;
export const DEFAULT_POLL_INTERVAL_MS = 600_000;
export const DEFAULT_HEARTBEAT_FILE = ".night-shift/heartbeat.json";

export interface HeartbeatRecord {
  ts: string;
  pid: number;
  run_id: string;
}

/** The heartbeat file path, after checking its folder is under the working directory or the temp folder. */
export function resolveHeartbeatPath(path: string): string {
  return resolveInside(resolveAllowedDir(dirname(path)), basename(path));
}

export interface HeartbeatOptions {
  path: string;
  runId: string;
  runsDir: string;
  intervalMs?: number;
  logEveryMs?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  pid?: number;
}

/** Writes the heartbeat file on a timer and a heartbeat run-log line at least every logEveryMs. Never throws. */
export class Heartbeat {
  readonly path: string;
  readonly #runId: string;
  readonly #intervalMs: number;
  readonly #logEveryMs: number;
  readonly #now: () => Date;
  readonly #pid: number;
  readonly #log: RunLog;
  #timer: ReturnType<typeof setInterval> | null = null;
  #lastLog = Number.NEGATIVE_INFINITY;
  beats = 0;

  constructor(o: HeartbeatOptions) {
    this.path = resolveHeartbeatPath(o.path);
    this.#runId = o.runId;
    this.#intervalMs = Math.min(o.intervalMs ?? 30_000, MAX_HEARTBEAT_INTERVAL_MS);
    this.#logEveryMs = Math.min(o.logEveryMs ?? MAX_HEARTBEAT_LOG_MS, MAX_HEARTBEAT_LOG_MS);
    this.#now = o.now ?? (() => new Date());
    this.#pid = o.pid ?? process.pid;
    this.#log = new RunLog({ dir: o.runsDir, runId: o.runId, now: this.#now, env: o.env });
  }

  /** One beat: the file always, the run-log line when logEveryMs has passed since the last one. */
  beat(note = "alive"): void {
    const now = this.#now();
    try {
      const rec: HeartbeatRecord = { ts: now.toISOString(), pid: this.#pid, run_id: this.#runId };
      writeJsonAtomic(this.path, rec);
      this.beats++;
    } catch {
      // A full disk must not stop the night; the supervisor sees a stale file and acts.
    }
    if (now.getTime() - this.#lastLog >= this.#logEveryMs) {
      try {
        this.#log.write({ agent: "system", finding_id: "-", step: "1 of 1", action: "heartbeat", result: `${note} (pid ${this.#pid})` });
        this.#lastLog = now.getTime();
      } catch {
        // Logged next time.
      }
    }
  }

  start(): void {
    if (this.#timer) return;
    this.beat("started");
    this.#timer = setInterval(() => this.beat(), this.#intervalMs);
  }

  stop(note = "stopped"): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#lastLog = Number.NEGATIVE_INFINITY;
    this.beat(note);
  }
}

/** True when a finding still has work: not terminal by its saved state (see chooseRoute in src/omega.ts). */
export function isEligible(stateDir: string, key: string): boolean {
  try {
    const state = readFindingState(stateDir, key);
    return chooseRoute(state, readSavedCheckpoint(stateDir, key) !== null) !== "terminal";
  } catch {
    // An unreadable state goes to runOmega, which records the problem for that finding only.
    return true;
  }
}

export interface LoopOptions {
  runId: string;
  stateDir: string;
  runsDir: string;
  pollIntervalMs: number;
  /** Stop after this many hours; unset runs until a signal. */
  maxHours?: number;
  /** Supervisor cutoff, fixed across restarts. */
  deadlineMs?: number;
  /** Fresh findings for this poll (already converted and sorted). May throw; the loop logs it and goes on. */
  poll: () => Promise<FindingRecord[]>;
  /** Works the eligible findings (runOmega); may throw, the loop logs it and goes on. */
  work: (findings: FindingRecord[], shouldStop: () => boolean) => Promise<OmegaSummary>;
  /** Final Morning Report when the loop stops. */
  finalReport?: () => void;
  signal?: AbortSignal;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  /** One human line per poll event (already free of secrets). */
  say?: (line: string) => void;
}

export interface LoopResult {
  polls: number;
  errors: number;
  stopped_by: "signal" | "max-hours";
}

/** Resolves after ms, or at once when the signal fires. */
export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function runLoop(o: LoopOptions): Promise<LoopResult> {
  const now = o.now ?? (() => new Date());
  const say = o.say ?? (() => {});
  const log = new RunLog({ dir: o.runsDir, runId: o.runId, now, env: o.env });
  const note = (action: string, result: string): void => {
    try {
      log.write({ agent: "system", finding_id: "-", step: "1 of 1", action, result });
    } catch {
      // never stop the loop for a log problem
    }
    say(`${action}: ${result}`);
  };
  const deadline = o.deadlineMs ?? (o.maxHours === undefined ? Number.POSITIVE_INFINITY : now().getTime() + o.maxHours * 3_600_000);
  const shouldStop = () => o.signal?.aborted || now().getTime() >= deadline;
  const out: LoopResult = { polls: 0, errors: 0, stopped_by: "signal" };
  note("loop start", `poll every ${o.pollIntervalMs} ms${o.maxHours === undefined ? "" : `, stop after ${o.maxHours} h`}`);

  while (!shouldStop()) {
    out.polls++;
    try {
      const fresh = await o.poll();
      if (shouldStop()) break;
      const eligible = fresh.filter((f) => isEligible(o.stateDir, f.key));
      note("poll", `${fresh.length} finding(s) from the source, ${eligible.length} eligible, ${fresh.length - eligible.length} terminal skipped`);
      if (shouldStop()) break;
      const sum = await o.work(eligible, shouldStop);
      note("poll done", Object.entries(sum.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ") || "nothing to do");
    } catch (err) {
      out.errors++;
      note("poll error", `${message(err)}; trying again next poll`);
    }
    if (o.signal?.aborted) break;
    const wait = Math.max(0, Math.min(o.pollIntervalMs, deadline - now().getTime()));
    await sleepUnlessAborted(wait, o.signal);
  }

  if (now().getTime() >= deadline) out.stopped_by = "max-hours";
  if (o.finalReport) {
    try {
      await o.finalReport();
    } catch (err) {
      note("report error", `final Morning Report not written: ${message(err)}`);
    }
  }
  note("loop stop", `${out.stopped_by}; ${out.polls} poll(s), ${out.errors} error(s)`);
  return out;
}
