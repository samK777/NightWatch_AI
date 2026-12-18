import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestOutcome, TestRun } from "../src/regression.ts";
import { compareRuns, parseJUnit, summarize } from "../src/regression.ts";

function run(tests: Record<string, TestOutcome> | null, exitCode = 0, status: TestRun["status"] = "completed"): TestRun {
  return {
    status,
    exitCode: status === "completed" ? exitCode : null,
    durationMs: 1000,
    tests: tests ? new Map(Object.entries(tests)) : null,
    outputTail: "",
    error: status === "error" ? "docker could not start the container" : undefined,
  };
}

test("C6 a test that passes on BASE and fails on BRANCH => FAIL", () => {
  const v = compareRuns(run({ "a::login": "passed", "a::logout": "passed" }), run({ "a::login": "failed", "a::logout": "passed" }, 1));
  assert.equal(v.verdict, "FAIL");
  assert.deepEqual(v.newFailures, ["a::login"]);
  assert.match(v.reasons[0], /'a::login' passed on BASE and failed on BRANCH/);
  assert.match(summarize(run({ x: "passed" }), run({ x: "failed" }), v), /^FAIL: /);
});

test("C6 failing before and after => no block", () => {
  const base = run({ "a::flaky": "failed", "a::ok": "passed" }, 1);
  const branch = run({ "a::flaky": "failed", "a::ok": "passed" }, 1);
  const v = compareRuns(base, branch);
  assert.equal(v.verdict, "PASS");
  assert.deepEqual(v.stillFailing, ["a::flaky"]);
  assert.equal(summarize(base, branch, v), "PASS | BASE 1 passed, BRANCH 1 passed; 1 still failing (not caused by the fix)");
});

test("C6 a timeout on either side => FAIL", () => {
  const branchTimeout = compareRuns(run({ a: "passed" }), run(null, 0, "timeout"));
  assert.equal(branchTimeout.verdict, "FAIL");
  assert.match(branchTimeout.reasons[0], /BRANCH tests timed out after 1000 ms/);
  const baseTimeout = compareRuns(run(null, 0, "timeout"), run({ a: "passed" }));
  assert.equal(baseTimeout.verdict, "FAIL");
  assert.match(baseTimeout.reasons[0], /BASE tests timed out/);
});

test("a sandbox error => FAIL with the error named", () => {
  const v = compareRuns(run({ a: "passed" }), run(null, 0, "error"));
  assert.equal(v.verdict, "FAIL");
  assert.match(v.reasons[0], /BRANCH sandbox error: docker could not start the container/);
  const unknown = compareRuns(run({ a: "passed" }), { ...run(null, 0, "error"), error: undefined });
  assert.match(unknown.reasons[0], /unknown/);
});

test("a test that disappears or becomes skipped on BRANCH => FAIL", () => {
  const gone = compareRuns(run({ a: "passed", b: "passed" }), run({ a: "passed" }));
  assert.equal(gone.verdict, "FAIL");
  assert.match(gone.reasons[0], /'b' passed on BASE and is missing on BRANCH/);
  const skipped = compareRuns(run({ a: "passed" }), run({ a: "skipped" }));
  assert.match(skipped.reasons[0], /skipped on BRANCH/);
  const none = compareRuns(run({ a: "passed" }), run({}));
  assert.ok(none.reasons.some((r) => /BRANCH reported 0 tests, BASE reported 1/.test(r)));
});

test("a new failing test on BRANCH => FAIL; a new passing one is fine", () => {
  assert.equal(compareRuns(run({ a: "passed" }), run({ a: "passed", b: "failed" })).verdict, "FAIL");
  assert.equal(compareRuns(run({ a: "passed" }), run({ a: "passed", b: "passed" })).verdict, "PASS");
});

test("without a JUnit report the exit codes are compared", () => {
  const broke = compareRuns(run(null, 0), run(null, 1));
  assert.equal(broke.verdict, "FAIL");
  assert.match(broke.reasons[0], /passed on BASE \(exit 0\) and failed on BRANCH \(exit 1\)/);
  assert.equal(compareRuns(run(null, 1), run(null, 1)).verdict, "PASS", "failing before and after does not block");
  assert.equal(compareRuns(run(null, 0), run(null, 0)).verdict, "PASS");
  assert.equal(summarize(run(null, 0), run(null, 0), compareRuns(run(null, 0), run(null, 0))), "PASS | BASE exit 0, BRANCH exit 0");
});

test("parseJUnit reads jest, pytest and node reporters, keeping the worst duplicate", () => {
  const xml = `<?xml version="1.0"?>
<testsuites>
  <testsuite name="s">
    <testcase classname="auth" name="login &amp; logout" time="0.1"/>
    <testcase classname="auth" name="reset"><failure message="boom">stack</failure></testcase>
    <testcase classname="auth" name="sso"><skipped/></testcase>
    <testcase classname="db" name="conn"><error message="x"/></testcase>
    <testcase name="dup" classname="d"></testcase>
    <testcase name="dup" classname="d"><failure/></testcase>
    <testcase name="dup2" classname="d"><skipped/></testcase>
    <testcase name="dup2" classname="d"></testcase>
    <testcase name="q &quot;x&quot; &lt;y&gt; &apos;z&apos;"/>
  </testsuite>
</testsuites>`;
  assert.deepEqual(Object.fromEntries(parseJUnit(xml)), {
    "auth::login & logout": "passed",
    "auth::reset": "failed",
    "auth::sso": "skipped",
    "db::conn": "failed",
    "d::dup": "failed",
    "d::dup2": "skipped",
    "::q \"x\" <y> 'z'": "passed",
  });
  assert.equal(parseJUnit("<testsuites/>").size, 0);
});
