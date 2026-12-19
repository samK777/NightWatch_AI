import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRuns, parseJUnit } from "../src/regression.ts";

test("Node 22 reports with no file attribute retain both occurrences in sandbox order", () => {
  const row = '<testcase name="a missing page is a 404" classname="test"/>';
  const tests = parseJUnit(`<testsuites>${row}${row}</testsuites>`, "by-order");
  assert.deepEqual([...tests.values()], ["passed", "passed"]);
});

test("a pre-existing failure cannot mask a regression with the same title in another file", () => {
  const run = (result: string) => ({
    status: "completed" as const,
    exitCode: 1,
    durationMs: 1,
    outputTail: "",
    tests: parseJUnit(`<testsuites>
      <testcase classname="test" name="missing page" file="docs.js"><failure/></testcase>
      <testcase classname="test" name="missing page" file="lines.js">${result}</testcase>
    </testsuites>`),
  });
  const base = run("");
  assert.equal(base.tests.size, 2);
  const verdict = compareRuns(base, run("<failure/>"));
  assert.equal(verdict.verdict, "FAIL");
  assert.deepEqual(verdict.newFailures, ["lines.js::test::missing page"]);
  assert.deepEqual(verdict.stillFailing, ["docs.js::test::missing page"]);
});
