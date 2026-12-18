import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ContractError,
  MAX_ATTEMPTS,
  applyFailure,
  fixBranchName,
  isInFlight,
  isRetryable,
  isTerminal,
  newFindingState,
  parseFindingRecord,
  parseResultRecord,
} from "../src/contracts.ts";

const NOW = new Date("2026-12-18T14:00:00.000Z");

const finding = {
  key: "AZx1-abc",
  rule: "javascript:S2076",
  type: "VULNERABILITY",
  severity: "CRITICAL",
  file: "src/routes/run.js",
  line_range: { start: 12, end: 14 },
  message: "Change this code to not construct the OS command from user-controlled data.",
  cwe: ["78"],
  security_category: "command-injection",
  effort_min: 30,
};

const result = {
  ts: "2026-12-18T14:00:00.000Z",
  run_id: "run-1",
  finding_id: "AZx1-abc",
  agent: "validator",
  step: "2 of 6",
  outcome: "ok",
  next_status: "fixing",
  reason: "reachable from src/server.js",
  verdict: "confirmed",
  evidence: ["src/server.js imports src/routes/run.js"],
  tokens_in: 0,
  tokens_out: 0,
  cost: 0,
  duration_ms: 12,
};

test("parseFindingRecord accepts a full record and keeps optional fields", () => {
  const r = parseFindingRecord(finding);
  assert.deepEqual(r, finding);
});

test("parseFindingRecord accepts a hotspot without optional fields", () => {
  const { cwe, security_category, effort_min, ...minimal } = finding;
  const r = parseFindingRecord({ ...minimal, type: "SECURITY_HOTSPOT" });
  assert.equal(r.type, "SECURITY_HOTSPOT");
  assert.equal(r.cwe, undefined);
  assert.equal(r.effort_min, undefined);
  assert.ok(cwe && security_category && effort_min);
});

test("parseFindingRecord rejects bad input with the field named", () => {
  const cases: Array<[unknown, string]> = [
    [null, "finding"],
    [[], "finding"],
    [{ ...finding, key: "" }, "key"],
    [{ ...finding, type: "BUG" }, "type"],
    [{ ...finding, severity: "HIGH" }, "severity"],
    [{ ...finding, file: "/etc/passwd" }, "file"],
    [{ ...finding, file: "src/../../x.js" }, "file"],
    [{ ...finding, line_range: { start: 5, end: 2 } }, "line_range"],
    [{ ...finding, line_range: { start: 0, end: 2 } }, "line_range"],
    [{ ...finding, line_range: { start: 1.5, end: 2 } }, "line_range"],
    [{ ...finding, line_range: "12-14" }, "line_range"],
    [{ ...finding, line_range: { start: "1", end: 2 } }, "start"],
    [{ ...finding, cwe: [78] }, "cwe"],
    [{ ...finding, security_category: "" }, "security_category"],
    [{ ...finding, effort_min: -1 }, "effort_min"],
    [{ ...finding, effort_min: Number.NaN }, "effort_min"],
  ];
  for (const [input, field] of cases) {
    assert.throws(
      () => parseFindingRecord(input),
      (e: unknown) => e instanceof ContractError && e.field === field,
      `expected ContractError on ${field} for ${JSON.stringify(input)}`,
    );
  }
});

test("parseResultRecord accepts a valid record", () => {
  assert.deepEqual(parseResultRecord(result), result);
  const { verdict, evidence, ...bare } = result;
  assert.ok(verdict && evidence);
  assert.deepEqual(parseResultRecord(bare), bare);
});

test("parseResultRecord rejects bad input with the field named", () => {
  const cases: Array<[unknown, string]> = [
    ["x", "result"],
    [{ ...result, step: "2/6" }, "step"],
    [{ ...result, step: "7 of 6" }, "step"],
    [{ ...result, step: "0 of 6" }, "step"],
    [{ ...result, ts: "2026-12-18 14:00" }, "ts"],
    [{ ...result, ts: "2026-13-45T99:00:00Z" }, "ts"],
    [{ ...result, agent: "tirion" }, "agent"],
    [{ ...result, outcome: "maybe" }, "outcome"],
    [{ ...result, next_status: "done" }, "next_status"],
    [{ ...result, verdict: "safe" }, "verdict"],
    [{ ...result, cost: -0.01 }, "cost"],
    [{ ...result, tokens_in: "5" }, "tokens_in"],
    [{ ...result, evidence: "one" }, "evidence"],
  ];
  for (const [input, field] of cases) {
    assert.throws(
      () => parseResultRecord(input),
      (e: unknown) => e instanceof ContractError && e.field === field,
      `expected ContractError on ${field}`,
    );
  }
});

test("terminal and in-flight statuses are disjoint and cover the right states", () => {
  assert.ok(isTerminal("pr_opened") && isTerminal("needs_human") && isTerminal("skipped"));
  assert.ok(!isTerminal("discarded") && !isTerminal("queued"));
  for (const s of ["validating", "fixing", "testing", "auditing"] as const) {
    assert.ok(isInFlight(s));
    assert.ok(!isTerminal(s));
  }
  assert.ok(!isInFlight("queued") && !isInFlight("pr_opened"));
});

test("fixBranchName makes fix/<finding-id> safe for git", () => {
  assert.equal(fixBranchName("AZx1-abc"), "fix/AZx1-abc");
  assert.equal(fixBranchName("a b:c~d^e"), "fix/a-b-c-d-e");
  assert.equal(fixBranchName("..lock.."), "fix/lock");
  assert.throws(() => fixBranchName("///"), ContractError);
});

test("newFindingState starts queued with zero attempts and UTC timestamps", () => {
  const s = newFindingState("run-1", "AZx1-abc", NOW);
  assert.equal(s.status, "queued");
  assert.equal(s.attempts, 0);
  assert.equal(s.restarts, 0);
  assert.equal(s.created_at, "2026-12-18T14:00:00.000Z");
  assert.equal(s.updated_at, s.created_at);
});

test("C7: first failure discards and stays retryable; second failure needs a human", () => {
  assert.equal(MAX_ATTEMPTS, 2);
  const start = { ...newFindingState("run-1", "F1", NOW), status: "testing" as const, branch: "fix/F1" };
  const later = new Date("2026-12-18T14:05:00.000Z");

  const first = applyFailure(start, "test 'login' passed on BASE, failed on BRANCH", later);
  assert.equal(first.status, "discarded");
  assert.equal(first.attempts, 1);
  assert.equal(first.branch, null);
  assert.equal(first.last_error, "test 'login' passed on BASE, failed on BRANCH");
  assert.equal(first.updated_at, "2026-12-18T14:05:00.000Z");
  assert.ok(isRetryable(first));

  const second = applyFailure({ ...first, status: "fixing" }, "tirion exited 1", later);
  assert.equal(second.status, "needs_human");
  assert.equal(second.attempts, 2);
  assert.ok(!isRetryable(second));
  assert.ok(isTerminal(second.status));
  assert.equal(start.attempts, 0, "input state is not mutated");
});
