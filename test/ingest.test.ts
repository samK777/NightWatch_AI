import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IngestError, PROBABILITY_TO_SEVERITY, convertRecord, ingestRecords, readFindingsFile, safeKey } from "../src/ingest.ts";
import { isSafeId } from "../src/paths.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "nw-ingest-"));
  dirs.push(d);
  return d;
};

const issue = (over: Record<string, unknown> = {}) => ({
  key: "AZq1-example",
  rule: "javascript:S2076",
  type: "VULNERABILITY",
  severity: "BLOCKER",
  file: "src/routes/greet.js",
  line: 9,
  status: "OPEN",
  message: "Change this code to not construct the OS command from user-controlled data.",
  ...over,
});
const reason = (raw: unknown): string => {
  const r = ingestRecords([raw]);
  assert.equal(r.findings.length, 0, "should have been rejected");
  return r.rejected[0]?.reason ?? "";
};

test("a reduced SonarIssue (what src/audit/sonar.ts returns) becomes the exact FindingRecord, nothing invented", () => {
  const { finding, keyRewrite, notes } = convertRecord(issue());
  assert.deepEqual(finding, {
    key: "AZq1-example",
    rule: "javascript:S2076",
    type: "VULNERABILITY",
    severity: "BLOCKER",
    file: "src/routes/greet.js",
    line_range: { start: 9, end: 9 },
    message: "Change this code to not construct the OS command from user-controlled data.",
  });
  assert.equal(keyRewrite, null);
  assert.deepEqual(notes, []);
});

test("a raw Web API issue: component prefix removed, textRange used, effort read", () => {
  const { finding } = convertRecord({
    key: "AZ9",
    rule: "javascript:S5144",
    type: "VULNERABILITY",
    severity: "CRITICAL",
    component: "ujj14kal_nightwatch-target:src/a/b.js",
    textRange: { startLine: 4, endLine: 6 },
    line: 4,
    status: "CONFIRMED",
    message: "m",
    effort: "30min",
    cwe: ["918"],
  });
  assert.equal(finding.file, "src/a/b.js");
  assert.deepEqual(finding.line_range, { start: 4, end: 6 });
  assert.equal(finding.effort_min, 30);
  assert.deepEqual(finding.cwe, ["918"]);
  assert.equal(convertRecord(issue({ effort: "2h" })).finding.effort_min, 120);
  const odd = convertRecord(issue({ effort: "3d" }));
  assert.equal(odd.finding.effort_min, undefined);
  assert.match(odd.notes[0] ?? "", /not understood/);
});

test("hotspot review priority maps HIGH/MEDIUM/LOW to CRITICAL/MAJOR/MINOR, and the category is kept", () => {
  assert.deepEqual(PROBABILITY_TO_SEVERITY, { HIGH: "CRITICAL", MEDIUM: "MAJOR", LOW: "MINOR" });
  for (const [p, s] of [["HIGH", "CRITICAL"], ["MEDIUM", "MAJOR"], ["LOW", "MINOR"]] as const) {
    const raw = { key: "H1", ruleKey: "javascript:S5122", component: "p:src/x.js", line: 3, status: "TO_REVIEW", message: "m", vulnerabilityProbability: p, securityCategory: "cors" };
    const { finding } = convertRecord(raw);
    assert.equal(finding.type, "SECURITY_HOTSPOT");
    assert.equal(finding.severity, s);
    assert.equal(finding.rule, "javascript:S5122");
    assert.equal(finding.security_category, "cors");
  }
  // The reduced SonarIssue form carries the probability in `severity`.
  assert.equal(convertRecord(issue({ type: "SECURITY_HOTSPOT", severity: "MEDIUM", status: "TO_REVIEW" })).finding.severity, "MAJOR");
});

test("an existing FindingRecord passes through the same key and validation rules", () => {
  const rec = { key: "K", rule: "r", type: "VULNERABILITY", severity: "MAJOR", file: "a.js", line_range: { start: 1, end: 2 }, message: "m" };
  assert.deepEqual(convertRecord(rec).finding, rec);
  assert.equal(convertRecord({ ...rec, key: "a b" }).finding.key, safeKey("a b"));
  assert.match(reason({ ...rec, file: "../x" }), /file/);
});

test("records that are not security findings, are not open, or cannot be placed are rejected with a reason", () => {
  assert.match(reason(issue({ type: "CODE_SMELL" })), /type CODE_SMELL is not supported/);
  assert.match(reason(issue({ type: "BUG" })), /type BUG is not supported/);
  assert.match(reason(issue({ type: undefined })), /type: missing/);
  assert.match(reason(issue({ severity: "HIGH" })), /severity: HIGH is not one of/); // impact level, deliberately not mapped
  assert.match(reason(issue({ severity: undefined })), /severity: missing/);
  assert.match(reason(issue({ type: "SECURITY_HOTSPOT", severity: undefined, vulnerabilityProbability: "URGENT" })), /no mapping/);
  assert.match(reason(issue({ type: "SECURITY_HOTSPOT", severity: undefined })), /needs vulnerabilityProbability/);
  for (const status of ["CLOSED", "RESOLVED", "REVIEWED", "FALSE_POSITIVE"]) assert.match(reason(issue({ status })), /not open/);
  assert.match(reason(issue({ line: null })), /no line number/);
  assert.match(reason(issue({ line: 0 })), /line_range/);
  assert.match(reason(issue({ textRange: { startLine: 9, endLine: 2 } })), /line_range/);
  assert.match(reason(issue({ file: undefined })), /file: missing/);
  assert.match(reason(issue({ rule: undefined })), /rule: missing/);
  assert.match(reason(issue({ message: undefined })), /message/);
  assert.match(reason("nope"), /not a JSON object/);
  assert.match(reason(issue({ key: "" })), /key: must be a non-empty string/);
});

test("unsafe file paths are rejected, never rewritten", () => {
  for (const file of ["../etc/passwd", "/etc/passwd", "src\\win.js", "a/../../b.js", "C:/x.js", "./a.js", "a//b.js", "a/./b.js", ".git/config", "src/.GIT/hooks/x", "a\0b.js"]) {
    assert.match(reason(issue({ file })), /file/, file);
  }
});

test("safe keys are preserved exactly; unsafe keys get a stable, collision-free, safe replacement", () => {
  assert.equal(safeKey("AZq1-example_1.2"), "AZq1-example_1.2");
  const a = safeKey("org:proj/issue 1");
  const b = safeKey("org_proj_issue_1");
  const c = safeKey("org:proj/issue_1");
  assert.ok(isSafeId(a) && isSafeId(b) && isSafeId(c));
  assert.equal(b, "org_proj_issue_1", "an already-safe key is untouched");
  assert.notEqual(a, c, "two different originals never share a replacement");
  assert.equal(safeKey("org:proj/issue 1"), a, "deterministic: the same on every restart");
  assert.ok(isSafeId(safeKey("../../etc")) && !safeKey("../../etc").includes(".."));
  assert.ok(isSafeId(safeKey("x".repeat(500) + "!")));
  assert.ok(isSafeId(safeKey("!!!")));
  const r = ingestRecords([issue({ key: "a b" })]);
  assert.deepEqual(r.rewrittenKeys, [{ index: 0, from: "a b", to: safeKey("a b") }]);
  assert.equal(r.findings[0]?.key, safeKey("a b"));
});

test("ingestRecords keeps going after bad records and reports their positions", () => {
  const r = ingestRecords([issue({ key: "A" }), issue({ key: "B", type: "BUG" }), 7, issue({ key: "C", status: "CLOSED" }), issue({ key: "D" })]);
  assert.equal(r.total, 5);
  assert.deepEqual(r.findings.map((f) => f.key), ["A", "D"]);
  assert.deepEqual(r.rejected.map((x) => [x.index, x.key]), [[1, "B"], [2, null], [3, "C"]]);
  assert.throws(() => ingestRecords({ issues: [] }), IngestError);
});

test("readFindingsFile requires a readable JSON array", () => {
  const d = tmp();
  writeFileSync(join(d, "ok.json"), JSON.stringify([issue()]));
  writeFileSync(join(d, "obj.json"), JSON.stringify({ issues: [] }));
  writeFileSync(join(d, "bad.json"), "{nope");
  assert.equal(readFindingsFile(join(d, "ok.json")).length, 1);
  assert.throws(() => readFindingsFile(join(d, "obj.json")), /must contain a JSON array/);
  assert.throws(() => readFindingsFile(join(d, "bad.json")), /not valid JSON/);
  assert.throws(() => readFindingsFile(join(d, "missing.json")), /cannot read findings file/);
});
