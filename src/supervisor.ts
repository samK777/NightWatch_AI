/**
 * Supervisor and watchdog for the night-shift runner, so an unattended run survives crashes, kill -9,
 * hangs and reboots.
 *
 *  - spawns `node scripts/night-shift.ts <child args>` with NW_RUN_ID and NW_HEARTBEAT_FILE set, in its
 *    own process group (a closed terminal's SIGHUP does not reach it);
 *  - restarts it after any exit while not stopping: after `restartDelayMs` (1 s), doubling for each
 *    rapid crash in a row (the child lived less than `rapidMs`), capped at `maxBackoffMs` (30 s);
 *  - watchdog: when the heartbeat file has not moved for `watchdogMs` (10 min), SIGKILLs the child's
 *    process group, which then restarts like any other exit;
 *  - crash-loop guard: when the same finding is in flight (IN_FLIGHT_STATUSES) at more than
 *    `crashLoopLimit` (3) crashes in a row, it is marked needs_human and the run goes on;
 *  - keeps the Mac awake with /usr/bin/caffeinate -dimsu -w <child pid> while the child runs;
 *  - stop(): SIGTERM to the child, SIGKILL to its group after `stopTimeoutMs`, no restart.
 *
 * Every event goes to runs/<run_id>.jsonl and runs/night-shift.log (src/runlog.ts, agent "system"). The
 * restart counter, the crash streaks and the child pid are kept in <stateDir>/supervisor.json (atomic
 * writes), so they survive the supervisor itself being restarted (launchd, reboot).
 */
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadDotEnv } from "./audit/config.ts";
import { IN_FLIGHT_STATUSES } from "./contracts.ts";
import { DEFAULT_STATE_DIR, assertSafeId, findExecutable, isSafeId, resolveAllowedDir, resolveInside, safeEnv } from "./paths.ts";
import { readFindingState, statePath, writeJsonAtomic } from "./remediation.ts";
import { RunLog } from "./runlog.ts";

export const DEFAULT_SCRIPT = "scripts/night-shift.ts";
export const DEFAULT_HEARTBEAT_FILE = ".night-shift/heartbeat.json";
export { DEFAULT_STATE_DIR };
export const DEFAULT_RUNS_DIR = "runs";
export const CAFFEINATE_BIN = "/usr/bin/caffeinate";
export const SUPERVISOR_STATE_FILE = "supervisor.json";
const LOG_STEP = "1 of 1";
/** finding_id of run-log lines about the process rather than a finding. */
const NO_FINDING = "-";
const STATE_SUFFIX = ".state.json";

export interface SupervisorOptions {
  /** Runner script, run with process.execPath. Default scripts/night-shift.ts. */
  script?: string;
  /** Arguments passed through to the runner (everything after `--`). */
  childArgs?: string[];
  /** Run id; default the runner's --run-id, else the saved one, else a new one. */
  runId?: string;
  /** Ignore the saved run id and start a new run. */
  newRun?: boolean;
  /** Default: the runner's --state, else NIGHTWATCH_STATE_DIR, else .nightwatch/state (the runner's resolution). */
  stateDir?: string;
  /** Default: the runner's --runs, else NIGHTWATCH_RUNS_DIR, else runs. */
  runsDir?: string;
  heartbeatFile?: string;
  watchdogMs?: number;
  checkMs?: number;
  restartDelayMs?: number;
  maxBackoffMs?: number;
  rapidMs?: number;
  stopTimeoutMs?: number;
  crashLoopLimit?: number;
  /** Path of caffeinate, or false to not keep the machine awake. Default /usr/bin/caffeinate on macOS. */
  caffeinate?: string | false;
  /** Base environment for the runner (PATH is always replaced by SAFE_PATH). */
  env?: NodeJS.ProcessEnv;
  /** Where the runner's stdout/stderr go; default this process's stdout/stderr. */
  output?: NodeJS.WritableStream;
  now?: () => Date;
}

export interface SupervisorState {
  run_id: string;
  /** Absolute wall-clock cutoff shared by all runner and supervisor restarts. */
  deadline_ms: number | null;
  /** Runner starts after the first one, over every supervisor process of this run. */
  restarts: number;
  starts: number;
  /** Consecutive crashes each in-flight finding was in flight for. */
  crash_streak: Record<string, number>;
  /** Pid of the running runner; null after it exited or was stopped. */
  child_pid: number | null;
  last_exit: { code: number | null; signal: string | null; at: string } | null;
  updated_at: string;
}

/** Value of `--name X` or `--name=X` in args (the last one wins), or undefined. */
export function optionValue(args: readonly string[], name: string): string | undefined {
  const flag = `--${name}`;
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === flag && i + 1 < args.length) value = args[++i];
    else if (a.startsWith(`${flag}=`)) value = a.slice(flag.length + 1);
  }
  return value;
}

/** Delay before the next start: base, doubled per rapid crash after the first, capped at max. */
export function backoffDelay(rapidCrashes: number, baseMs: number, maxMs: number): number {
  if (rapidCrashes <= 1) return Math.min(baseMs, maxMs);
  return Math.min(maxMs, baseMs * 2 ** Math.min(rapidCrashes - 1, 20));
}

/** "exit code 1", "signal SIGKILL". */
export function describeExit(code: number | null, signal: string | null): string {
  return signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
}

/** A plain file path whose folder is under the allowed roots (src/paths.ts). */
function allowedFile(file: string): string {
  return resolveInside(resolveAllowedDir(dirname(file)), basename(file));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw new Error("cannot verify runner liveness; refusing to start");
  }
}

/** Detached runner's group only. Its leader may have exited; never fall back to a recycled PID. */
function killGroup(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Group already gone.
  }
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** Ids (file stems) of findings whose saved FindingState is in an in-flight status. */
export function inFlightFindings(stateDir: string): string[] {
  const dir = resolveAllowedDir(stateDir);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const file of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
    if (!file.endsWith(STATE_SUFFIX)) continue;
    const stem = file.slice(0, -STATE_SUFFIX.length);
    if (!isSafeId(stem)) continue;
    const state = readFindingState(dir, stem);
    if (state && IN_FLIGHT_STATUSES.includes(state.status)) out.push(stem);
  }
  return out;
}

/** Marks a finding needs_human with last_error, through the FindingState helpers (atomic write). */
export function markNeedsHuman(stateDir: string, findingStem: string, lastError: string, now: Date): boolean {
  assertSafeId("finding", findingStem);
  const state = readFindingState(stateDir, findingStem);
  if (!state) return false;
  writeJsonAtomic(statePath(stateDir, findingStem), { ...state, status: "needs_human", last_error: lastError, updated_at: now.toISOString() });
  return true;
}

export class Supervisor {
  readonly runId: string;
  readonly stateDir: string;
  readonly runsDir: string;
  readonly heartbeatFile: string;
  /**
   * Tirion's absolute path, found on the supervisor's own PATH before the runner gets SAFE_PATH (Tirion usually lives
   * in ~/.local/bin, which SAFE_PATH leaves out). Null when the runner is told already (NIGHTWATCH_TIRION_BIN,
   * --tirion-bin, a stand-in --fixer) or nothing was found; then the runner reports the problem itself.
   */
  readonly tirionBin: string | null;
  readonly statePath: string;
  readonly script: string;
  readonly childArgs: readonly string[];
  #state: SupervisorState;
  readonly #saved: SupervisorState | null;
  #started = false;
  #active = false;
  #rejectStopped: (error: unknown) => void = () => {};
  readonly #log: RunLog;
  readonly #o: Required<Pick<SupervisorOptions, "watchdogMs" | "checkMs" | "restartDelayMs" | "maxBackoffMs" | "rapidMs" | "stopTimeoutMs" | "crashLoopLimit">>;
  readonly #caffeinate: string | false;
  readonly #env: NodeJS.ProcessEnv;
  readonly #output: NodeJS.WritableStream | undefined;
  readonly #now: () => Date;
  #child: ChildProcess | null = null;
  #childStartedAt = 0;
  #watchdog: NodeJS.Timeout | null = null;
  #restartTimer: NodeJS.Timeout | null = null;
  #killTimer: NodeJS.Timeout | null = null;
  #deadlineTimer: NodeJS.Timeout | null = null;
  #watchdogFired = false;
  #rapidCrashes = 0;
  #stopping = false;
  #stopped: Promise<void>;
  #resolveStopped: () => void = () => {};

  constructor(options: SupervisorOptions = {}) {
    this.childArgs = [...(options.childArgs ?? [])];
    this.#now = options.now ?? (() => new Date());
    this.#env = { ...(options.env ?? process.env) };
    this.#output = options.output;
    this.script = allowedFile(options.script ?? DEFAULT_SCRIPT);
    // Never promote arbitrary dotenv entries (notably NODE_OPTIONS) into the spawned Node environment.
    const config = { ...this.#env };
    loadDotEnv(optionValue(this.childArgs, "dotenv") ?? ".env", config);
    const fromEnv = (name: string): string | undefined => config[name]?.trim() || undefined;
    const directory = (name: string, override: string | undefined, fallback: string): string => {
      const flag = optionValue(this.childArgs, name)?.trim();
      if (flag && override !== undefined && resolveAllowedDir(flag) !== resolveAllowedDir(override)) {
        throw new RangeError(`supervisor directory differs from the runner's --${name}`);
      }
      return resolveAllowedDir(override ?? (flag || fromEnv(`NIGHTWATCH_${name.toUpperCase()}_DIR`) || fallback));
    };
    this.stateDir = directory("state", options.stateDir, DEFAULT_STATE_DIR);
    this.runsDir = directory("runs", options.runsDir, DEFAULT_RUNS_DIR);
    // The runner prefers its own --heartbeat over NW_HEARTBEAT_FILE, so the watchdog must watch that file too.
    const childHeartbeat = optionValue(this.childArgs, "heartbeat");
    this.heartbeatFile = allowedFile(options.heartbeatFile ?? childHeartbeat ?? DEFAULT_HEARTBEAT_FILE);
    if (childHeartbeat !== undefined && allowedFile(childHeartbeat) !== this.heartbeatFile) {
      throw new RangeError("--heartbeat differs from the runner's --heartbeat");
    }
    this.statePath = resolveInside(this.stateDir, SUPERVISOR_STATE_FILE);
    const told = fromEnv("NIGHTWATCH_TIRION_BIN") ?? optionValue(this.childArgs, "tirion-bin") ?? optionValue(this.childArgs, "fixer");
    this.tirionBin = told === undefined ? findExecutable("tirion", this.#env) : null;
    this.#o = {
      watchdogMs: options.watchdogMs ?? 600_000,
      checkMs: options.checkMs ?? 5_000,
      restartDelayMs: options.restartDelayMs ?? 1_000,
      maxBackoffMs: options.maxBackoffMs ?? 30_000,
      rapidMs: options.rapidMs ?? 60_000,
      stopTimeoutMs: options.stopTimeoutMs ?? 30_000,
      crashLoopLimit: options.crashLoopLimit ?? 3,
    };
    for (const [name, v] of Object.entries(this.#o)) {
      if (!Number.isInteger(v) || v < 1) throw new RangeError(`${name} must be a positive integer`);
    }
    const defaultCaffeinate = process.platform === "darwin" && existsSync(CAFFEINATE_BIN) ? CAFFEINATE_BIN : false;
    this.#caffeinate = options.caffeinate === undefined ? defaultCaffeinate : options.caffeinate;

    const saved = this.#readState();
    this.#saved = structuredClone(saved);
    const childRunId = optionValue(this.childArgs, "run-id");
    if (options.runId && childRunId && options.runId !== childRunId) {
      throw new RangeError(`--run-id ${options.runId} differs from the runner's --run-id ${childRunId}`);
    }
    const reuse = options.newRun ? undefined : saved?.run_id;
    const runId = options.runId ?? childRunId ?? reuse ?? `night-${this.#now().toISOString().replaceAll(":", "-").replaceAll(".", "-")}`;
    this.runId = assertSafeId("run id", runId);
    this.#state =
      saved && saved.run_id === this.runId
        ? saved
        : { run_id: this.runId, deadline_ms: null, restarts: 0, starts: 0, crash_streak: {}, child_pid: null, last_exit: null, updated_at: this.#now().toISOString() };
    const separator = this.childArgs.indexOf("--");
    const args = separator < 0 ? this.childArgs : this.childArgs.slice(0, separator);
    const hours = optionValue(args, "max-hours");
    if (args.includes("--loop") && (hours !== undefined || args.includes("--max-hours"))) {
      const cutoff = this.#now().getTime() + Math.ceil(Number(hours) * 3_600_000);
      if (!(Number(hours) > 0) || !Number.isSafeInteger(cutoff)) throw new RangeError("--max-hours must be a positive number within range");
      this.#state.deadline_ms ??= cutoff;
    }
    this.#log = new RunLog({ dir: this.runsDir, runId: this.runId, now: this.#now, env: this.#env });
    this.#stopped = new Promise((resolve, reject) => {
      this.#resolveStopped = resolve;
      this.#rejectStopped = reject;
    });
  }

  /** A copy of the persisted state. */
  get state(): SupervisorState {
    return structuredClone(this.#state);
  }

  /** Pid of the running runner, or null. */
  get childPid(): number | null {
    return this.#child?.pid ?? null;
  }

  /** Starts the runner; the promise resolves once stop() has finished. */
  async start(): Promise<void> {
    if (this.#started || this.#stopping) throw new Error("supervisor already started or stopped");
    this.#started = true;
    mkdirSync(this.stateDir, { recursive: true });
    // A kernel-backed lock: no PID-file check/unlink race or stale lock after SIGKILL.
    // Never unlink this database: a new inode would let another supervisor lock it too.
    const lock = new DatabaseSync(resolveInside(this.stateDir, "supervisor.lock.sqlite"));
    try {
      try {
        lock.exec("BEGIN EXCLUSIVE");
      } catch {
        throw new Error("cannot acquire supervisor lock; another supervisor may be running");
      }
      if (JSON.stringify(this.#readState()) !== JSON.stringify(this.#saved)) {
        throw new Error("supervisor state changed before lock acquisition; retry with a new supervisor");
      }
      await this.#reapOrphan();
      if (this.#stopping) return;
      this.#active = true;
      this.#write("start", `supervisor started (pid ${process.pid}, restarts so far ${this.#state.restarts})`);
      this.#armDeadline();
      this.#spawnChild();
      await this.#stopped;
    } finally {
      this.#active = false;
      if (this.#deadlineTimer) clearTimeout(this.#deadlineTimer);
      lock.close();
      this.#resolveStopped();
    }
  }

  #armDeadline(): void {
    if (this.#stopping || this.#state.deadline_ms === null) return;
    const left = this.#state.deadline_ms - this.#now().getTime();
    if (left <= 0) {
      void this.stop("max-hours deadline reached");
      return;
    }
    // Node timers overflow above 2^31-1 ms. Recheck wall time periodically after sleep.
    this.#deadlineTimer = setTimeout(() => this.#armDeadline(), Math.min(left, 5_000));
  }

  /** Hard stop: SIGTERM to the runner, SIGKILL to its group after stopTimeoutMs, no restart. */
  async stop(reason = "stop requested"): Promise<void> {
    if (!this.#active) {
      this.#stopping = true;
      return;
    }
    if (this.#stopping) return this.#stopped;
    this.#stopping = true;
    if (this.#deadlineTimer) clearTimeout(this.#deadlineTimer);
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
    this.#write("stop", `stopping: ${reason}`);
    const child = this.#child;
    if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        // Already gone; the exit handler finishes the stop.
      }
      const pid = child.pid;
      this.#killTimer = setTimeout(() => killGroup(pid, "SIGKILL"), this.#o.stopTimeoutMs);
    } else {
      this.#finishStop();
    }
    return this.#stopped;
  }

  #finishStop(): void {
    if (this.#killTimer) clearTimeout(this.#killTimer);
    this.#killTimer = null;
    this.#clearWatchdog();
    this.#state.child_pid = null;
    this.#saveState();
    this.#write("stopped", `supervisor stopped (restarts ${this.#state.restarts})`);
    this.#resolveStopped();
  }

  #readState(): SupervisorState | null {
    let v: (Partial<SupervisorState> & { launching?: boolean }) | null;
    try {
      v = JSON.parse(readFileSync(this.statePath, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error("cannot read saved supervisor state; refusing to start");
    }
    if (!v || !isSafeId(v.run_id) || v.launching || (v.child_pid !== null &&
      (typeof v.child_pid !== "number" || !Number.isInteger(v.child_pid) || v.child_pid <= 1 || v.child_pid > 0x7fffffff))) {
      throw new Error("uncertain runner ownership in saved supervisor state; refusing to start");
    }
    if (v.deadline_ms != null && !Number.isSafeInteger(v.deadline_ms)) throw new RangeError("invalid saved supervisor deadline_ms");
    const n = (x: unknown) => (typeof x === "number" && Number.isInteger(x) && x >= 0 ? x : 0);
    const streak: Record<string, number> = {};
    for (const [k, c] of Object.entries(v.crash_streak ?? {})) if (isSafeId(k)) streak[k] = n(c);
    return {
      run_id: v.run_id,
      deadline_ms: v.deadline_ms ?? null,
      restarts: n(v.restarts),
      starts: n(v.starts),
      crash_streak: streak,
      child_pid: v.child_pid,
      last_exit: v.last_exit ?? null,
      updated_at: typeof v.updated_at === "string" ? v.updated_at : "",
    };
  }

  #saveState(): void {
    this.#state.updated_at = this.#now().toISOString();
    try {
      writeJsonAtomic(this.statePath, this.#state);
    } catch (err) {
      this.#write("state error", `could not save supervisor state: ${(err as Error).message}`);
    }
  }

  /** One run-log line (agent "system"); a log problem never stops the supervisor. */
  #write(action: string, result: string, human?: string, findingId = NO_FINDING): void {
    try {
      this.#log.write({ agent: "system", finding_id: findingId, step: LOG_STEP, action, result }, human ?? result);
    } catch {
      // Logging must never kill the crew.
    }
  }

  /** Heartbeat {ts, pid, run_id} of the current runner: its ts (else the file's mtime), or null. */
  #lastBeat(pid: number): number | null {
    try {
      const v = readJsonFile(this.heartbeatFile) as { ts?: unknown; pid?: unknown } | null;
      if (v && typeof v.pid === "number" && v.pid !== pid) return null;
      const ts = v && typeof v.ts === "string" ? Date.parse(v.ts) : Number.NaN;
      if (Number.isFinite(ts)) return ts;
      return existsSync(this.heartbeatFile) ? statSync(this.heartbeatFile).mtimeMs : null;
    } catch {
      return null;
    }
  }

  /**
   * A runner left behind by a supervisor that was killed: only when the heartbeat file names that very pid
   * and is fresh (so a reused pid is never signalled), it gets SIGTERM, then SIGKILL to its group.
   */
  async #reapOrphan(): Promise<void> {
    // Always inspect the previous run, including for --new-run or an explicit different ID.
    const pid = this.#saved?.child_pid;
    const hb = readJsonFile(this.heartbeatFile) as { pid?: unknown; run_id?: unknown; ts?: unknown } | null;
    if (typeof hb?.pid === "number" && hb.pid !== pid && Number.isInteger(hb.pid) && hb.pid > 1 &&
        hb.pid <= 0x7fffffff && isAlive(hb.pid)) {
      throw new Error("heartbeat belongs to another live process; refusing to start");
    }
    if (pid == null) return;
    const leader = isAlive(pid);
    const group = isAlive(-pid);
    if (!leader && !group) return;
    const age = typeof hb?.ts === "string" ? this.#now().getTime() - Date.parse(hb.ts) : NaN;
    if (!leader || !group || pid === process.pid || hb?.pid !== pid || hb.run_id !== this.#saved?.run_id ||
        !Number.isFinite(age) || age < 0 || age > this.#o.watchdogMs) {
      throw new Error("cannot verify live runner ownership from heartbeat; refusing to start");
    }
    this.#write("orphan stop", `stopping runner pid ${pid} left by an earlier supervisor`);
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      killGroup(pid, signal);
      const deadline = Date.now() + this.#o.stopTimeoutMs;
      while (isAlive(-pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      if (!isAlive(-pid) && !isAlive(pid)) return;
    }
    throw new Error("previous runner group did not exit; refusing to start");
  }

  #spawnChild(): void {
    if (this.#stopping) return;
    this.#restartTimer = null;
    if (this.#state.deadline_ms !== null && this.#now().getTime() >= this.#state.deadline_ms) {
      void this.stop("max-hours deadline reached");
      return;
    }
    if (this.#state.starts > 0) {
      this.#state.restarts++;
      this.#write("restart", `restart ${this.#state.restarts}`, `restarted (restart ${this.#state.restarts})`);
    }
    mkdirSync(dirname(this.heartbeatFile), { recursive: true });
    const env = safeEnv({
      ...this.#env,
      NIGHTWATCH_STATE_DIR: this.stateDir,
      NIGHTWATCH_RUNS_DIR: this.runsDir,
      NW_RUN_ID: this.runId,
      NW_DEADLINE_MS: this.#state.deadline_ms?.toString(),
      NW_HEARTBEAT_FILE: this.heartbeatFile,
      ...(this.tirionBin ? { NIGHTWATCH_TIRION_BIN: this.tirionBin } : {}),
    });
    // If killed between spawn and publishing the PID, leave evidence that a runner may exist.
    writeJsonAtomic(this.statePath, { ...this.#state, launching: true });
    const child = spawn(process.execPath, [this.script, ...this.childArgs], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    this.#child = child;
    this.#childStartedAt = this.#now().getTime();
    this.#watchdogFired = false;
    const out = this.#output ?? process.stdout;
    const err = this.#output ?? process.stderr;
    child.stdout?.on("data", (b: Buffer) => this.#forward(out, b));
    child.stderr?.on("data", (b: Buffer) => this.#forward(err, b));
    let exited = false;
    const onExit = (code: number | null, signal: string | null) => {
      if (exited) return;
      exited = true;
      this.#onExit(child, code, signal);
    };
    child.once("exit", onExit);
    child.once("error", (e) => {
      this.#write("spawn error", `runner could not start: ${e.message}`);
      if (child.pid === undefined) onExit(null, null);
    });
    this.#state.starts++;
    this.#state.child_pid = child.pid ?? null;
    this.#saveState();
    if (child.pid === undefined) return;
    this.#write("process start", `pid ${child.pid}`, `process started (pid ${child.pid})`);
    this.#keepAwake(child.pid);
    this.#watchdog = setInterval(() => this.#checkHeartbeat(child), this.#o.checkMs);
  }

  #forward(stream: NodeJS.WritableStream, chunk: Buffer): void {
    try {
      stream.write(chunk);
    } catch {
      // A closed terminal must not stop the crew.
    }
  }

  #keepAwake(pid: number): void {
    if (!this.#caffeinate) return;
    if (!existsSync(this.#caffeinate)) {
      this.#write("keep awake", `skipped: ${this.#caffeinate} not found`);
      return;
    }
    try {
      const c = spawn(this.#caffeinate, ["-dimsu", "-w", String(pid)], { env: safeEnv({}), detached: true, stdio: "ignore" });
      c.on("error", () => {});
      c.unref();
    } catch {
      // Keeping awake is best effort.
    }
  }

  #checkHeartbeat(child: ChildProcess): void {
    if (this.#stopping || child !== this.#child || this.#watchdogFired || child.pid === undefined) return;
    const beat = Math.max(this.#childStartedAt, this.#lastBeat(child.pid) ?? 0);
    const age = this.#now().getTime() - beat;
    if (age <= this.#o.watchdogMs) return;
    this.#watchdogFired = true;
    this.#write("watchdog kill", `no heartbeat for ${Math.round(age / 1000)}s; SIGKILL pid ${child.pid}`, `watchdog killed the process (no heartbeat for ${Math.round(age / 1000)}s)`);
    killGroup(child.pid, "SIGKILL");
  }

  #clearWatchdog(): void {
    if (this.#watchdog) clearInterval(this.#watchdog);
    this.#watchdog = null;
  }

  #onExit(child: ChildProcess, code: number | null, signal: string | null): void {
    if (child !== this.#child) return;
    this.#clearWatchdog();
    // The leader can exit before grandchildren (including ones holding our pipes open).
    if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
    this.#child = null;
    const at = this.#now();
    this.#state.child_pid = null;
    this.#state.last_exit = { code, signal, at: at.toISOString() };
    const how = describeExit(code, signal);
    if (!this.#stopping && this.#state.deadline_ms !== null && at.getTime() >= this.#state.deadline_ms) {
      void this.stop("max-hours deadline reached");
      return;
    }
    if (this.#stopping) {
      this.#write("process stop", how, `process stopped (${how})`);
      this.#finishStop();
      return;
    }
    const cause = this.#watchdogFired ? "watchdog" : "crash";
    this.#write("crash", `${cause}: ${how}`, `process stopped (${how})`);
    this.#crashLoopGuard(at);
    const lived = at.getTime() - this.#childStartedAt;
    this.#rapidCrashes = lived < this.#o.rapidMs ? this.#rapidCrashes + 1 : 1;
    const delay = backoffDelay(this.#rapidCrashes, this.#o.restartDelayMs, this.#o.maxBackoffMs);
    this.#saveState();
    this.#restartTimer = setTimeout(() => {
      try {
        this.#spawnChild();
      } catch (error) {
        this.#rejectStopped(error);
      }
    }, delay);
  }

  #crashLoopGuard(at: Date): void {
    let inFlight: string[];
    try {
      inFlight = inFlightFindings(this.stateDir);
    } catch {
      inFlight = [];
    }
    const next: Record<string, number> = {};
    for (const id of inFlight) next[id] = (this.#state.crash_streak[id] ?? 0) + 1;
    for (const [id, count] of Object.entries(next)) {
      if (count <= this.#o.crashLoopLimit) continue;
      const error = `crash loop: ${count} restarts`;
      try {
        if (markNeedsHuman(this.stateDir, id, error, at)) this.#write("crash loop", `needs_human: ${error}`, `${id} went to needs_human (${error})`, id);
      } catch (err) {
        this.#write("crash loop", `could not mark ${id}: ${(err as Error).message}`, undefined, id);
      }
      delete next[id];
    }
    this.#state.crash_streak = next;
  }
}
