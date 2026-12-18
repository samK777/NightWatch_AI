/**
 * Baseline-vs-branch regression compare (E4, C6).
 *
 * The repo's own test command runs on BASE (latest main) and on BRANCH (fix/<id>) in the sandbox.
 *  - a test that passes on BASE and fails, is skipped or disappears on BRANCH => FAIL;
 *  - a test failing on both BASE and BRANCH => not a regression, no block;
 *  - a timeout or sandbox error on either side => FAIL.
 */

export type TestOutcome = "passed" | "failed" | "skipped";

export interface TestRun {
  status: "completed" | "timeout" | "error";
  exitCode: number | null;
  durationMs: number;
  /** Per-test outcomes from a JUnit report, keyed "[file::]classname::name"; null when no report was produced. */
  tests: Map<string, TestOutcome> | null;
  /** Last part of the output, for the log and the PR body. */
  outputTail: string;
  error?: string;
}

export interface RegressionVerdict {
  verdict: "PASS" | "FAIL";
  reasons: string[];
  newFailures: string[];
  stillFailing: string[];
}

function decode(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function attr(attrs: string, name: string): string {
  const m = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(attrs);
  return m ? decode(m[1]) : "";
}

/** Parses JUnit XML (jest-junit, pytest --junitxml, node --test-reporter=junit, mocha-junit-reporter). */
export function parseJUnit(xml: string, duplicates: "worst" | "by-order" = "worst"): Map<string, TestOutcome> {
  const tests = new Map<string, TestOutcome>();
  const occurrences = new Map<string, number>();
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of xml.matchAll(re)) {
    const attrs = m[1];
    const body = m[3] ?? "";
    const file = attr(attrs, "file");
    const key = `${file ? `${file}::` : ""}${attr(attrs, "classname")}::${attr(attrs, "name")}`;
    let outcome: TestOutcome = "passed";
    if (/<(failure|error)\b/.test(body)) outcome = "failed";
    else if (/<skipped\b/.test(body)) outcome = "skipped";
    // Node 22 can omit file entirely. Match repeated titles by report order in the sandbox.
    // NUL cannot occur in XML, so a literal test title cannot collide with this suffix.
    if (duplicates === "by-order") {
      const n = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, n);
      tests.set(n === 1 ? key : `${key}\0${n}`, outcome);
      continue;
    }
    const prev = tests.get(key);
    // Duplicate names: keep the worst outcome so a failure is never hidden.
    if (!prev || outcome === "failed" || (outcome === "skipped" && prev === "passed")) tests.set(key, outcome);
  }
  return tests;
}

function runProblem(label: string, run: TestRun): string | null {
  if (run.status === "timeout") return `${label} tests timed out after ${run.durationMs} ms`;
  if (run.status === "error") return `${label} sandbox error: ${run.error ?? "unknown"}`;
  return null;
}

export function compareRuns(base: TestRun, branch: TestRun): RegressionVerdict {
  const reasons: string[] = [];
  const newFailures: string[] = [];
  const stillFailing: string[] = [];
  for (const [label, run] of [["BASE", base], ["BRANCH", branch]] as const) {
    const problem = runProblem(label, run);
    if (problem) reasons.push(problem);
  }
  if (reasons.length > 0) return { verdict: "FAIL", reasons, newFailures, stillFailing };

  if (base.tests && branch.tests) {
    if (base.tests.size > 0 && branch.tests.size === 0) {
      reasons.push(`BRANCH reported 0 tests, BASE reported ${base.tests.size}`);
    }
    for (const [name, before] of base.tests) {
      const after = branch.tests.get(name);
      if (before === "passed" && after !== "passed") {
        newFailures.push(name);
        reasons.push(`'${name}' passed on BASE and ${after ?? "is missing"} on BRANCH`);
      } else if (before === "failed" && after === "failed") {
        stillFailing.push(name);
      }
    }
    for (const [name, after] of branch.tests) {
      if (!base.tests.has(name) && after === "failed") {
        newFailures.push(name);
        reasons.push(`'${name}' is new on BRANCH and fails`);
      }
    }
  } else {
    // No per-test report: fall back to the exit code of the one-command test.
    if (base.exitCode === 0 && branch.exitCode !== 0) {
      reasons.push(`tests passed on BASE (exit 0) and failed on BRANCH (exit ${branch.exitCode})`);
    }
  }
  return { verdict: reasons.length === 0 ? "PASS" : "FAIL", reasons, newFailures, stillFailing };
}

/** One line for the log, e.g. "PASS: 41 passed on BASE, 41 on BRANCH; 2 still failing (not caused by the fix)". */
export function summarize(base: TestRun, branch: TestRun, v: RegressionVerdict): string {
  const count = (r: TestRun) =>
    r.tests ? `${[...r.tests.values()].filter((o) => o === "passed").length} passed` : `exit ${r.exitCode}`;
  const tail = v.stillFailing.length > 0 ? `; ${v.stillFailing.length} still failing (not caused by the fix)` : "";
  const head = v.verdict === "PASS" ? "PASS" : `FAIL: ${v.reasons[0]}`;
  return `${head} | BASE ${count(base)}, BRANCH ${count(branch)}${tail}`;
}
