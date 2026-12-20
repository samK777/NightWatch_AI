// Stand-in runner for the supervisor tests (no Docker, no model). It appends one JSON line per start to
// <dir>/starts.jsonl ({pid, run_id, heartbeat, args}) and then behaves as --mode says:
//   crash     exit 1 after --after ms (default 100)
//   beat      write the heartbeat every 100 ms and run until SIGTERM (then append "term" and exit 0)
//   hang      never write a heartbeat; run until killed
//   inflight  write <state>/<finding>.state.json with status "fixing", then exit 1 after --after ms
// Usage: node supervisor-child.mjs --dir D --mode M [--after MS] [--state S --finding F]
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    mode: { type: "string", default: "beat" },
    after: { type: "string", default: "100" },
    state: { type: "string" },
    finding: { type: "string" },
    "run-id": { type: "string" },
    runs: { type: "string" },
    loop: { type: "boolean" },
  },
});
const runId = process.env.NW_RUN_ID ?? "";
const heartbeat = process.env.NW_HEARTBEAT_FILE ?? "";
appendFileSync(join(values.dir, "starts.jsonl"), `${JSON.stringify({ pid: process.pid, run_id: runId, heartbeat, path: process.env.PATH, args: process.argv.slice(2) })}\n`);

const beat = () => {
  const tmp = `${heartbeat}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, run_id: runId }));
  renameSync(tmp, heartbeat);
};
const after = Number(values.after);

switch (values.mode) {
  case "crash":
    setTimeout(() => process.exit(1), after);
    break;
  case "inflight": {
    mkdirSync(values.state, { recursive: true });
    const file = join(values.state, `${values.finding}.state.json`);
    const now = new Date().toISOString();
    const prev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    if (prev?.status === "needs_human") {
      // The guard took it out of the loop; keep running like a healthy runner.
      setInterval(beat, 100);
      beat();
      break;
    }
    writeFileSync(file, JSON.stringify({ run_id: runId, finding_id: values.finding, status: "fixing", branch: null, pr_url: null, attempts: 0, last_error: null, created_at: now, updated_at: now, restarts: 0 }));
    setTimeout(() => process.exit(1), after);
    break;
  }
  case "hang":
    setInterval(() => {}, 1000);
    break;
  default:
    process.on("SIGTERM", () => {
      appendFileSync(join(values.dir, "starts.jsonl"), `${JSON.stringify({ term: process.pid })}\n`);
      process.exit(0);
    });
    setInterval(beat, 100);
    beat();
}
