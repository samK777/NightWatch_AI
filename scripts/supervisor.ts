/**
 * Keeps the night-shift runner alive for an unattended run (src/supervisor.ts).
 *
 *   npm run supervise -- [supervisor options] -- <night-shift args>
 *   npm run supervise -- -- --loop --from-sonar <project-key>
 *
 * Supervisor options:
 *   --run-id ID            run id (default: the runner's --run-id, else the saved one, else a new one)
 *   --new-run              ignore the saved run id and start a new run
 *   --heartbeat FILE       heartbeat file (default the runner's --heartbeat, else .night-shift/heartbeat.json)
 *   --watchdog-ms N        kill and restart after N ms without a heartbeat (default 600000)
 *   --check-ms N           heartbeat check interval (default 5000)
 *   --restart-delay-ms N   delay before a restart (default 1000), doubled per rapid crash
 *   --max-backoff-ms N     cap of that delay (default 30000)
 *   --rapid-ms N           a runner that lived less than this crashed rapidly (default 60000)
 *   --stop-timeout-ms N    SIGKILL the runner this long after SIGTERM on stop (default 30000)
 *   --crash-loop-limit N   needs_human after a finding was in flight at more than N crashes (default 3)
 *   --script FILE          runner script (default scripts/night-shift.ts)
 *   --no-caffeinate        do not keep the Mac awake
 *
 * State and runs folders come from the runner's --state and --runs, else NIGHTWATCH_STATE_DIR / NIGHTWATCH_RUNS_DIR,
 * including --dotenv FILE (default .env), else .nightwatch/state and runs. Only one supervisor per state folder.
 * The heartbeat file defaults to the runner's --heartbeat.
 * SIGTERM/SIGINT stop the runner and exit without a restart; SIGHUP is ignored.
 */
import { parseArgs } from "node:util";
import { Supervisor } from "../src/supervisor.ts";

const USAGE = "usage: npm run supervise -- [--run-id ID] [--watchdog-ms N] ... -- <night-shift args> (see scripts/supervisor.ts)";

function int(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`--${name} must be a positive integer`);
  return n;
}

function main(): void {
  const argv = process.argv.slice(2);
  const split = argv.indexOf("--");
  const own = split === -1 ? argv : argv.slice(0, split);
  const childArgs = split === -1 ? [] : argv.slice(split + 1);
  const { values } = parseArgs({
    args: own,
    strict: true,
    allowPositionals: false,
    options: {
      "run-id": { type: "string" },
      "new-run": { type: "boolean", default: false },
      heartbeat: { type: "string" },
      "watchdog-ms": { type: "string" },
      "check-ms": { type: "string" },
      "restart-delay-ms": { type: "string" },
      "max-backoff-ms": { type: "string" },
      "rapid-ms": { type: "string" },
      "stop-timeout-ms": { type: "string" },
      "crash-loop-limit": { type: "string" },
      script: { type: "string" },
      "no-caffeinate": { type: "boolean", default: false },
    },
  });
  const sup = new Supervisor({
    childArgs,
    runId: values["run-id"],
    newRun: values["new-run"],
    heartbeatFile: values.heartbeat,
    watchdogMs: int("watchdog-ms", values["watchdog-ms"]),
    checkMs: int("check-ms", values["check-ms"]),
    restartDelayMs: int("restart-delay-ms", values["restart-delay-ms"]),
    maxBackoffMs: int("max-backoff-ms", values["max-backoff-ms"]),
    rapidMs: int("rapid-ms", values["rapid-ms"]),
    stopTimeoutMs: int("stop-timeout-ms", values["stop-timeout-ms"]),
    crashLoopLimit: int("crash-loop-limit", values["crash-loop-limit"]),
    script: values.script,
    ...(values["no-caffeinate"] ? { caffeinate: false as const } : {}),
  });

  // A closed terminal or a gone log reader must not kill the crew.
  process.on("SIGHUP", () => {});
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  const stop = (signal: string) => {
    // Let any in-progress orphan cleanup drain before Node exits successfully.
    void sup.stop(`received ${signal}`);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  console.log(`# supervisor ${process.pid}: run ${sup.runId}`);
  void sup.start().catch((err: unknown) => {
    console.error(`supervisor: ${(err as Error).message}`);
    process.exitCode = 1;
  });
}

try {
  main();
} catch (err) {
  console.error(`supervisor: ${(err as Error).message}`);
  console.error(USAGE);
  process.exit(2);
}
