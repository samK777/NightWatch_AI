// Log injection (S5145): a value with CR/LF from the command line or a findings file cannot forge an extra log line.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatReport, printableSettings, sanitizeLogText } from "../src/nightshift.ts";
import type { OmegaSummary } from "../src/omega.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "nw-loginj-"));
  dirs.push(d);
  return d;
};

test("sanitizeLogText turns every control character into a space and leaves other text alone", () => {
  assert.equal(sanitizeLogText("a\nb\r\nc\u001b[31md\u0000e\u007ff\u0085g\th"), "a b  c [31md e f g h");
  assert.equal(sanitizeLogText("plain text: ünïcode, quotes \" and ' stay"), "plain text: ünïcode, quotes \" and ' stay");
  assert.equal(sanitizeLogText(`${"\n".repeat(10_000)}x`).length, 10_001);
});

test("report and settings lines cannot be split by a CR/LF in a value", () => {
  const omega: OmegaSummary = {
    run_id: "run-x",
    counts: { ready_for_pr: 0, pr_opened: 0, needs_human: 0, skipped: 0, discarded: 0, failed: 1, invalid: 0, duplicate: 0 },
    outcomes: [{ finding_id: "F", disposition: "failed", status: "fixing", routes: ["run"], remediation: null, audit: null, pr: null, error: "boom\r2026 FORGED pr_opened" }],
    report: null,
    report_error: null,
  };
  const report = { run_id: "run-x", started_at: "a", finished_at: "b", findings_file: "f.json\nFORGED line", ingest: { total: 1, accepted: 1, rejected: [], rewrittenKeys: [], notes: [] }, omega };
  const lines = formatReport(report, {}).split("\n");
  assert.ok(lines.every((l) => !l.startsWith("FORGED") && !l.includes("\r")), lines.join(" | "));
  assert.ok(lines.some((l) => l.includes("f.json FORGED line")));
  assert.deepEqual(printableSettings([["state dir", "/tmp/x\nFORGED: 1"]], {}), ["state dir: /tmp/x FORGED: 1"]);
});

test("CLI: a findings path holding a newline is printed on one line, never as a forged second line", () => {
  const d = tmp();
  const forged = join(d, "missing.json\nFORGED night-shift line\r# fake");
  const r = spawnSync(process.execPath, [resolve("scripts/night-shift.ts"), "--findings", forged, "--dry-run", "--dotenv", join(d, "none.env")], {
    cwd: d,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
  });
  assert.equal(r.status, 2);
  const out = r.stdout + r.stderr;
  assert.ok(!out.includes("\r"), "no carriage return reaches the output");
  for (const line of out.split("\n")) assert.ok(!line.startsWith("FORGED"), `forged line: ${JSON.stringify(line)}`);
  assert.match(r.stderr, /missing\.json FORGED night-shift line/);
});
