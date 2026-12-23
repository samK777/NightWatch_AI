// Stand-in runner for the supervisor tests (no Docker, no model). It appends one JSON line per start to
// <dir>/starts.jsonl ({pid, run_id, heartbeat, args}) and then behaves as --mode says:
//   crash     exit 1 after --after ms (default 100)
//   beat      write the heartbeat every 100 ms and run until SIGTERM (then append "term" and exit 0)
//   hang      never write a heartbeat; run until killed
//   inflight  write <state>/<finding>.state.json with status "fixing", then exit 1 after --after ms
// Usage: node supervisor-child.mjs --dir D --mode M [--after MS] [--state S --finding F]
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { assertSafeId, resolveAllowedDir, resolveInside } from "../../src/paths.ts";

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    mode: { type: "string", default: "beat" },
    after: { type: "string", default: "100" },
    state: { type: "string" },
    finding: { type: "string" },
    "run-id": { type: "string" },
    runs: { type: "string" },
    dotenv: { type: "string" },
    loop: { type: "boolean" },
    "max-hours": { type: "string" },
  },
});
// Every path from the command line or the environment must stay under the working directory or the temp
// folder, and every file name in it must be a safe id.
const dir = resolveAllowedDir(values.dir);
const startsFile = resolveInside(dir, "starts.jsonl");
const runId = assertSafeId("run id", process.env.NW_RUN_ID);
const heartbeatEnv = process.env.NW_HEARTBEAT_FILE ?? "";
const heartbeat = resolveInside(resolveAllowedDir(dirname(heartbeatEnv)), assertSafeId("heartbeat file", basename(heartbeatEnv)));
const heartbeatTmp = resolveInside(dirname(heartbeat), `${basename(heartbeat)}.tmp`);
appendFileSync(startsFile, `${JSON.stringify({ pid: process.pid, run_id: runId, deadline: process.env.NW_DEADLINE_MS, heartbeat, state: process.env.NIGHTWATCH_STATE_DIR, runs: process.env.NIGHTWATCH_RUNS_DIR, hasProbe: !!process.env.NW_DOTENV_PROBE, path: process.env.PATH, args: process.argv.slice(2) })}\n`);

const beat = () => {
  writeFileSync(heartbeatTmp, JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, run_id: runId }));
  renameSync(heartbeatTmp, heartbeat);
};
const after = Number(values.after);

switch (values.mode) {
  case "crash":
    setTimeout(() => process.exit(1), after);
    break;
  case "inflight": {
    const stateDir = resolveAllowedDir(values.state);
    const finding = assertSafeId("finding", values.finding);
    mkdirSync(stateDir, { recursive: true });
    const file = resolveInside(stateDir, `${finding}.state.json`);
    const now = new Date().toISOString();
    const prev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    if (prev?.status === "needs_human") {
      // The guard took it out of the loop; keep running like a healthy runner.
      setInterval(beat, 100);
      beat();
      break;
    }
    // Atomic like the real runner, so readers never see a half-written file.
    writeFileSync(`${file}.tmp`, JSON.stringify({ run_id: runId, finding_id: finding, status: "fixing", branch: null, pr_url: null, attempts: 0, last_error: null, created_at: now, updated_at: now, restarts: 0 }));
    renameSync(`${file}.tmp`, file);
    setTimeout(() => process.exit(1), after);
    break;
  }
  case "hang":
    setInterval(() => {}, 1000);
    break;
  default:
    process.on("SIGTERM", () => {
      appendFileSync(startsFile, `${JSON.stringify({ term: process.pid })}\n`);
      process.exit(0);
    });
    if (values.mode === "descendant") {
      const worker = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
      writeFileSync(resolveInside(dir, "worker.pid"), String(worker.pid));
    }
    setInterval(beat, 100);
    beat();
}
