import { test } from "node:test";
import assert from "node:assert/strict";
import { ContractError } from "../../src/contracts.ts";
import type { ResultRecord } from "../../src/contracts.ts";
import type { RemediationHandoff } from "../../src/remediation.ts";
import { checkReadyForAudit, parseHandoff } from "../../src/audit/handoff.ts";
import { AUDIT_AGENTS } from "../../src/audit/types.ts";

function result(over: Partial<ResultRecord> = {}): ResultRecord {
  return {
    ts: "2026-12-19T03:10:00.000Z",
    run_id: "night-1",
    finding_id: "e2e-greet-s2076",
    agent: "system",
    step: "4 of 4",
    outcome: "ok",
    next_status: "auditing",
    reason: "diff passes the guard rails; handed to the Auditor",
    tokens_in: 0,
    tokens_out: 0,
    cost: 0,
    duration_ms: 12,
    ...over,
  };
}

/** Shaped like the final output of src/remediation.ts after a successful run. */
function handoff(over: Partial<RemediationHandoff> = {}): RemediationHandoff {
  return {
    finding_id: "e2e-greet-s2076",
    status: "auditing",
    branch: "fix/e2e-greet-s2076",
    commit: "3f9c2a1b7d4e5f60718293a4b5c6d7e8f9012345",
    regression: { verdict: "PASS", reasons: [], summary: "PASS: 15 passed on BASE, 15 on BRANCH" },
    guard: { ok: true, violations: [] },
    results: [result({ agent: "validator", step: "1 of 4", next_status: "fixing", verdict: "confirmed" }), result()],
    ...over,
  };
}

test("a handoff that passed every step is ready and survives a JSON round trip", () => {
  const h = parseHandoff(JSON.parse(JSON.stringify(handoff())));
  assert.deepEqual(h, handoff());
  assert.deepEqual(checkReadyForAudit(h), { ready: true, reasons: [] });
});

test("each failed earlier step blocks the audit with its own reason", () => {
  const cases: Array<[Partial<RemediationHandoff>, RegExp]> = [
    [{ status: "needs_human" }, /status is 'needs_human'/],
    [{ branch: null }, /no fix branch/],
    [{ branch: "fix/other" }, /branch 'fix\/other' is not 'fix\/e2e-greet-s2076'/],
    [{ commit: null }, /no fix commit/],
    [{ commit: "HEAD" }, /not a git SHA/],
    [{ regression: null }, /no regression report/],
    [{ regression: { verdict: "FAIL", reasons: ["'greets' passed on BASE and failed on BRANCH"], summary: "FAIL" } }, /regression FAIL: 'greets'/],
    [{ guard: null }, /no guard-rail report/],
    [{ guard: { ok: false, violations: ["touches test/greet.test.js"] } }, /guard rails rejected the diff: touches test/],
    [{ results: [] }, /no step results/],
    [{ results: [result({ outcome: "fail", next_status: "discarded" })] }, /ended fail -> discarded/],
    [{ results: [result({ finding_id: "other" })] }, /last result is for 'other'/],
  ];
  for (const [over, why] of cases) {
    const r = checkReadyForAudit(handoff(over));
    assert.equal(r.ready, false, JSON.stringify(over));
    assert.ok(r.reasons.some((x) => why.test(x)), `${JSON.stringify(over)} -> ${r.reasons.join(" | ")}`);
  }
});

test("a guard report marked ok but listing violations is still rejected", () => {
  const r = checkReadyForAudit(handoff({ guard: { ok: true, violations: ["NOSONAR added"] } }));
  assert.equal(r.ready, false);
});

test("a branch built from an unsafe finding id is compared with fixBranchName", () => {
  const id = "AY/12 34";
  const r = checkReadyForAudit(handoff({ finding_id: id, branch: "fix/AY-12-34", results: [result({ finding_id: id })] }));
  assert.deepEqual(r, { ready: true, reasons: [] });
});

test("parseHandoff names the bad field", () => {
  const bad: Array<[unknown, string]> = [
    [null, "handoff"],
    [{ ...handoff(), finding_id: "" }, "finding_id"],
    [{ ...handoff(), status: "merged" }, "status"],
    [{ ...handoff(), branch: 7 }, "branch"],
    [{ ...handoff(), regression: { verdict: "OK", reasons: [], summary: "x" } }, "regression.verdict"],
    [{ ...handoff(), regression: { verdict: "PASS", reasons: "none", summary: "x" } }, "regression.reasons"],
    [{ ...handoff(), guard: { ok: "yes", violations: [] } }, "guard.ok"],
    [{ ...handoff(), results: "none" }, "results"],
    [{ ...handoff(), results: [{ ...result(), outcome: "great" }] }, "results[0].outcome"],
  ];
  for (const [value, field] of bad) {
    assert.throws(
      () => parseHandoff(value),
      (e: unknown) => e instanceof ContractError && e.field === field,
      `expected ContractError on ${field}`,
    );
  }
});

test("the stage writes only agent names reserved in the shared contracts", () => {
  assert.deepEqual(Object.values(AUDIT_AGENTS), ["auditor(sonarqube)", "pr", "reporter"]);
});
