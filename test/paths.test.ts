import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import {
  SAFE_PATH,
  UnsafePathError,
  assertSafeId,
  gitBin,
  isSafeId,
  resolveAllowedDir,
  resolveBin,
  resolveTirion,
  resolveInside,
  safeEnv,
  safeStem,
  tarBin,
} from "../src/paths.ts";
import { checkpointPath, statePath } from "../src/remediation.ts";
import { RunLog, oneLine } from "../src/runlog.ts";

test("CLI cannot select an arbitrary executable or traverse to one", () => {
  const env = { PATH: "", NIGHTWATCH_TIRION_BIN: process.execPath };
  assert.equal(resolveTirion(process.execPath, env), process.execPath);
  assert.equal(resolveTirion(process.execPath, { PATH: "" }), null);
  assert.equal(resolveTirion("/bin/sh", env), null);
  assert.equal(resolveTirion("../tirion", env), null);
  assert.equal(resolveTirion("tirion", { PATH: "" }), null);
});
const UUID = "27cf27e1-c942-42a3-9cf8-d547ac1440f2";

test("isSafeId accepts the finding and run ids used in runs/ and evidence", () => {
  for (const id of ["e2e-greet-s2076", "AZx1-abc", `standin-escalation-${UUID}`, "e2e-d2-r2", "d2-astra", "run-2026-12-18T03-12-00-000Z", "v1.2"]) {
    assert.ok(isSafeId(id), id);
    assert.equal(assertSafeId("id", id), id);
  }
});

test("isSafeId rejects traversal, absolute paths, slashes and empty ids", () => {
  for (const id of ["../x", "..", ".", "a/../b", "/etc/passwd", "a/b", "a\\b", "C:\\x", "", "x\0y", "a..b", "a b", "x".repeat(201), 42, null]) {
    assert.equal(isSafeId(id), false, String(id));
    assert.throws(() => assertSafeId("finding id", id), UnsafePathError);
  }
});

test("safeStem keeps safe ids and reduces anything else to one safe file name", () => {
  assert.equal(safeStem("e2e-greet-s2076", "finding"), "e2e-greet-s2076");
  assert.equal(safeStem(`standin-escalation-${UUID}`, "run"), `standin-escalation-${UUID}`);
  assert.equal(safeStem("AYx:1/2", "finding"), "AYx-1-2");
  assert.equal(safeStem("../../etc/passwd", "finding"), "etc-passwd");
  assert.equal(safeStem("a/../b", "finding"), "a-.-b");
  assert.equal(safeStem("///", "finding"), "finding");
  assert.equal(safeStem("..", "finding"), "finding");
  for (const id of ["../x", "/abs", "a/b", "..\\..\\x", "a....b"]) assert.ok(isSafeId(safeStem(id, "f")), id);
});

test("resolveInside keeps a file name inside its base and rejects anything that leaves it", () => {
  const base = mkdtempSync(join(tmpdir(), "nw-paths-"));
  try {
    assert.equal(resolveInside(base, "e2e-greet-s2076.state.json"), join(resolve(base), "e2e-greet-s2076.state.json"));
    for (const name of ["../x", "..", ".", "", "/etc/passwd", "a/b", "a\\b", "sub/../../x"]) {
      assert.throws(() => resolveInside(base, name), UnsafePathError, name);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("resolveAllowedDir accepts folders under the working directory or temp folder only", () => {
  assert.equal(resolveAllowedDir("runs"), resolve("runs"));
  assert.equal(resolveAllowedDir(join(tmpdir(), "nw-x", "state")), resolve(tmpdir(), "nw-x", "state"));
  assert.throws(() => resolveAllowedDir("/etc"), UnsafePathError);
  assert.throws(() => resolveAllowedDir("/srv/a/../elsewhere", ["/srv/a"]), UnsafePathError, ".. cannot climb out of a root");
  assert.throws(() => resolveAllowedDir(""), UnsafePathError);
  assert.equal(resolveAllowedDir("/srv/a/b", ["/srv/a"]), "/srv/a/b");
  assert.throws(() => resolveAllowedDir("/srv/ab", ["/srv/a"]), UnsafePathError, "a sibling with the same prefix is outside");
});

test("state and run-log paths stay inside their folders whatever the finding or run id", () => {
  const root = mkdtempSync(join(tmpdir(), "nw-paths-"));
  try {
    const state = join(root, "state");
    assert.equal(statePath(state, "e2e-greet-s2076"), join(state, "e2e-greet-s2076.state.json"));
    assert.equal(checkpointPath(state, "../../evil"), join(state, "evil.checkpoint.json"));
    assert.equal(statePath(state, "/etc/passwd"), join(state, "etc-passwd.state.json"));
    assert.throws(() => statePath("/etc", "x"), UnsafePathError, "a state folder outside cwd and tmp is refused");
    const log = new RunLog({ dir: join(root, "runs"), runId: "../../escape", env: {} });
    assert.equal(log.jsonlPath, join(root, "runs", "escape.jsonl"));
    const run = new RunLog({ dir: join(root, "runs"), runId: `standin-escalation-${UUID}`, env: {} });
    assert.equal(run.jsonlPath, join(root, "runs", `standin-escalation-${UUID}.jsonl`));
    assert.throws(() => new RunLog({ dir: "/etc/nw-runs", runId: "r", env: {} }), UnsafePathError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("child processes get a fixed PATH and absolute git/tar binaries", () => {
  for (const dir of SAFE_PATH.split(":")) assert.ok(isAbsolute(dir), dir);
  const env = safeEnv({ PATH: "/tmp/evil:/usr/bin", HOME: "/home/x" });
  assert.equal(env.PATH, SAFE_PATH);
  assert.equal(env.HOME, "/home/x");
  for (const bin of [gitBin(), tarBin()]) {
    assert.ok(isAbsolute(bin), bin);
    assert.ok(SAFE_PATH.split(":").some((d) => bin.startsWith(`${d}/`)), bin);
  }
  assert.throws(() => resolveBin("../git"), UnsafePathError);
  assert.throws(() => resolveBin("no-such-binary-nightwatch"), UnsafePathError);
});

test("oneLine folds whitespace runs that hold a line break into one space and keeps the rest", () => {
  assert.equal(oneLine("a \n  b"), "a b");
  assert.equal(oneLine("a\r\n\tb\n\nc"), "a b c");
  assert.equal(oneLine("a   b\tc"), "a   b\tc");
  assert.equal(oneLine("\nstart end\n"), " start end ");
  assert.equal(oneLine(" ".repeat(50_000) + "x"), " ".repeat(50_000) + "x");
});
