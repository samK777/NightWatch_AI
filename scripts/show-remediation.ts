/** Read only: display recorded evidence, never create workflow events. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { RemediationResult } from "../src/remediation.ts";

function records(file: string): RemediationResult[] {
  const text = readFileSync(`evidence/${file}.txt`, "utf8");
  return [...text.matchAll(/^\{\r?\n[\s\S]*?^\}\r?$/gm)].map(match => JSON.parse(match[0]));
}

function show(file: string, label: string, expected: string[]) {
  const attempts = records(file);
  assert.deepEqual(attempts.map(a => a.status), expected, file);
  const id = attempts[0].results[0].run_id;
  assert.match(id, /^[\w-]+$/);
  const events = readFileSync(`runs/${id}.jsonl`, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  const steps = attempts.flatMap(a => a.results);
  const handoffs = events.filter(e => e.action.startsWith("handoff "));
  assert.equal(handoffs.length, steps.length);
  console.log(`\n${label} | evidence/${file}.txt | runs/${id}.jsonl`);
  for (const [i, step] of steps.entries()) {
    const event = handoffs[i];
    assert.equal(event.run_id, step.run_id);
    assert.equal(event.finding_id, step.finding_id);
    assert.equal(event.agent, step.agent);
    assert.equal(event.step, step.step);
    assert.equal(event.result, `${step.outcome} -> ${step.next_status}: ${step.reason}`);
    console.log(`${event.ts} ${event.step} ${event.agent}: ${event.result}`);
    if (step.agent === "validator") {
      assert.ok(step.evidence?.length, "Missing static reachability evidence");
      console.log(`  ${step.evidence.join("; ")}`);
    }
  }
  for (const a of attempts) console.log(`${a.finding_id}: ${a.status} | ${a.commit ?? "no retained commit"}`);
  return attempts;
}

console.log("RECORDED OUTPUT — hand-built inputs, not a live run or a Sonar verdict");
const [fix] = show("e10-astra", "E10: real Tirion + Docker", ["auditing"]);
assert.ok(fix.commit && fix.guard?.ok && fix.regression?.verdict === "PASS");
const failures = show("standin-escalation", "Regression exercise: STAND-IN fixer + Docker, not live D2", ["discarded", "needs_human"]);
assert.deepEqual(failures.map(a => a.attempts), [1, 2]);
assert.ok(failures.every(a => a.finding_id === failures[0].finding_id && a.regression?.verdict === "FAIL" && !a.branch));
