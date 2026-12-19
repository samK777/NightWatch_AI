import { test } from "node:test";
import assert from "node:assert/strict";
import type { FindingRecord } from "../../src/contracts.ts";
import { loadAuditConfig } from "../../src/audit/config.ts";
import {
  LINE_TOLERANCE,
  PAGE_SIZE,
  SonarClient,
  SonarError,
  buildEvidence,
  componentToFile,
  matchOriginal,
  newSecurityIssues,
  parseHotspot,
  parseIssue,
  sonarFailures,
  waitForTask,
} from "../../src/audit/sonar.ts";
import type { SonarIssue } from "../../src/audit/types.ts";
import { FakeHttp } from "./fake-http.ts";

const TOKEN = "sqa_test_token_abcdef";
const PROJECT = "ujj14kal_nightwatch-target";
const cfg = loadAuditConfig({ SONAR_TOKEN: TOKEN, SONAR_ORGANIZATION: "ujj14kal", SONAR_PROJECT_KEY: PROJECT });

const FINDING: FindingRecord = {
  key: "e2e-greet-s2076",
  rule: "javascript:S2076",
  type: "VULNERABILITY",
  severity: "BLOCKER",
  file: "src/routes/greet.js",
  line_range: { start: 9, end: 9 },
  message: "Change this code to not construct the OS command from user-controlled data.",
};

function issue(over: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key: "AY1",
    rule: FINDING.rule,
    type: "VULNERABILITY",
    file: FINDING.file,
    line: 9,
    severity: "BLOCKER",
    status: "OPEN",
    message: FINDING.message,
    ...over,
  };
}

const rawIssue = (over: Record<string, unknown> = {}) => ({
  key: "AY1",
  rule: FINDING.rule,
  component: `${PROJECT}:${FINDING.file}`,
  line: 9,
  severity: "BLOCKER",
  status: "OPEN",
  message: FINDING.message,
  type: "VULNERABILITY",
  ...over,
});

test("componentToFile strips the project prefix only", () => {
  assert.equal(componentToFile(`${PROJECT}:src/a.js`, PROJECT), "src/a.js");
  assert.equal(componentToFile("other:src/a.js", PROJECT), "other:src/a.js");
});

test("parseIssue and parseHotspot read lines from textRange when line is absent", () => {
  assert.deepEqual(parseIssue(rawIssue({ line: undefined, textRange: { startLine: 12 } }), PROJECT), issue({ line: 12 }));
  assert.equal(parseIssue(rawIssue({ type: "SOMETHING_NEW" }), PROJECT).type, "CODE_SMELL");
  const h = parseHotspot(
    { key: "H1", component: `${PROJECT}:src/x.js`, ruleKey: "javascript:S4790", status: "TO_REVIEW", vulnerabilityProbability: "LOW", message: "hash", line: 3 },
    PROJECT,
  );
  assert.deepEqual(h, { key: "H1", rule: "javascript:S4790", type: "SECURITY_HOTSPOT", file: "src/x.js", line: 3, severity: "LOW", status: "TO_REVIEW", message: "hash" });
});

test("the client refuses to start without a token or project key", () => {
  assert.throws(() => new SonarClient(loadAuditConfig({ SONAR_PROJECT_KEY: "p" }).sonar), (e: unknown) => e instanceof SonarError && e.kind === "not_configured");
  assert.throws(() => new SonarClient(loadAuditConfig({ SONAR_TOKEN: TOKEN }).sonar), (e: unknown) => e instanceof SonarError && e.kind === "not_configured");
});

test("vulnerabilities() sends the right query, omits branch for main and follows pages", async () => {
  const page1 = Array.from({ length: PAGE_SIZE }, (_, i) => rawIssue({ key: `K${i}`, line: i + 1 }));
  const http = new FakeHttp().on("GET", "/api/issues/search", (c) =>
    c.url.searchParams.get("p") === "1"
      ? { json: { paging: { pageIndex: 1, pageSize: PAGE_SIZE, total: PAGE_SIZE + 1 }, issues: page1 } }
      : { json: { paging: { pageIndex: 2, pageSize: PAGE_SIZE, total: PAGE_SIZE + 1 }, issues: [rawIssue({ key: "last" })] } },
  );
  const client = new SonarClient(cfg.sonar, http.fetch);
  const all = await client.vulnerabilities(null);
  assert.equal(all.length, PAGE_SIZE + 1);
  assert.equal(all.at(-1)!.key, "last");
  const q = http.calls[0]!.url.searchParams;
  assert.equal(q.get("componentKeys"), PROJECT);
  assert.equal(q.get("organization"), "ujj14kal");
  assert.equal(q.get("types"), "VULNERABILITY");
  assert.equal(q.get("resolved"), "false");
  assert.equal(q.get("ps"), String(PAGE_SIZE));
  assert.equal(q.has("branch"), false);
  assert.equal(http.calls[0]!.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(http.calls.length, 2);
});

test("securityIssues() merges vulnerabilities and TO_REVIEW hotspots of a branch", async () => {
  const http = new FakeHttp()
    .on("GET", "/api/issues/search", { json: { paging: { total: 1 }, issues: [rawIssue()] } })
    .on("GET", "/api/hotspots/search", { json: { paging: { total: 1 }, hotspots: [{ key: "H", component: `${PROJECT}:a.js`, ruleKey: "r", status: "TO_REVIEW" }] } });
  const got = await new SonarClient(cfg.sonar, http.fetch).securityIssues("fix/x");
  assert.deepEqual(got.map((i) => i.type), ["VULNERABILITY", "SECURITY_HOTSPOT"]);
  const hs = http.callsTo("/api/hotspots/search")[0]!.url.searchParams;
  assert.equal(hs.get("projectKey"), PROJECT);
  assert.equal(hs.get("status"), "TO_REVIEW");
  assert.equal(hs.get("branch"), "fix/x");
});

test("qualityGate() parses status and conditions; unknown status becomes NONE", async () => {
  const http = new FakeHttp().on("GET", "/api/qualitygates/project_status", (c) => ({
    json:
      c.url.searchParams.get("branch") === "fix/ok"
        ? { projectStatus: { status: "OK", conditions: [] } }
        : c.url.searchParams.get("branch") === "fix/bad"
          ? { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_security_rating", actualValue: "5", errorThreshold: "1" }] } }
          : { projectStatus: {} },
  }));
  const c = new SonarClient(cfg.sonar, http.fetch);
  assert.deepEqual(await c.qualityGate("fix/ok"), { status: "OK", conditions: [] });
  assert.deepEqual(await c.qualityGate("fix/bad"), {
    status: "ERROR",
    conditions: [{ metric: "new_security_rating", status: "ERROR", actual: "5", threshold: "1" }],
  });
  assert.equal((await c.qualityGate("fix/none")).status, "NONE");
  assert.equal(c.dashboardUrl("fix/ok"), `https://sonarcloud.io/dashboard?id=${PROJECT}&branch=fix%2Fok`);
});

test("API errors become SonarError('api') without the token", async () => {
  const http = new FakeHttp().on("GET", "/api/ce/task", { status: 401, text: `invalid ${TOKEN}` });
  await assert.rejects(new SonarClient(cfg.sonar, http.fetch).task("T1"), (e: unknown) => e instanceof SonarError && e.kind === "api" && !e.message.includes(TOKEN));
});

function taskSequence(...statuses: Array<{ status: string; errorMessage?: string }>): FakeHttp {
  let i = 0;
  return new FakeHttp().on("GET", "/api/ce/task", () => ({ json: { task: { id: "T1", ...statuses[Math.min(i++, statuses.length - 1)] } } }));
}

test("waitForTask polls until SUCCESS", async () => {
  const http = taskSequence({ status: "PENDING" }, { status: "IN_PROGRESS" }, { status: "SUCCESS" });
  const slept: number[] = [];
  const t = await waitForTask(new SonarClient(cfg.sonar, http.fetch), "T1", { timeoutMs: 60_000, intervalMs: 5, sleep: async (ms) => void slept.push(ms) });
  assert.equal(t.status, "SUCCESS");
  assert.deepEqual(slept, [5, 5]);
});

test("waitForTask throws on FAILED/CANCELED with Sonar's message, and on timeout", async () => {
  await assert.rejects(
    waitForTask(new SonarClient(cfg.sonar, taskSequence({ status: "FAILED", errorMessage: "out of memory" }).fetch), "T1", { timeoutMs: 1000 }),
    (e: unknown) => e instanceof SonarError && e.kind === "task_failed" && /FAILED: out of memory/.test(e.message),
  );
  let clock = 0;
  await assert.rejects(
    waitForTask(new SonarClient(cfg.sonar, taskSequence({ status: "PENDING" }).fetch), "T1", {
      timeoutMs: 100,
      intervalMs: 40,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    }),
    (e: unknown) => e instanceof SonarError && e.kind === "timeout" && /still PENDING after 100 ms/.test(e.message),
  );
});

test("matchOriginal: gone, still present, and moved lines judged against the base count", () => {
  // Fixed: the branch no longer reports it.
  assert.equal(matchOriginal(FINDING, [issue()], []), null);
  // Still there on the same line.
  assert.deepEqual(matchOriginal(FINDING, [issue()], [issue({ key: "B1" })]), issue({ key: "B1" }));
  // Code above moved it to line 30: the base had one, the branch has one -> not fixed.
  assert.deepEqual(matchOriginal(FINDING, [issue()], [issue({ key: "B1", line: 30 })])?.line, 30);
  // Base had two, branch has one left -> the targeted one went away.
  assert.equal(matchOriginal(FINDING, [issue(), issue({ key: "AY2", line: 40 })], [issue({ key: "B2", line: 41 })]), null);
  // Other rules or files never match.
  assert.equal(matchOriginal(FINDING, [], [issue({ rule: "javascript:S3649" }), issue({ file: "src/other.js" })]), null);
});

test("matchOriginal without a base issue uses the line tolerance", () => {
  assert.equal(matchOriginal(FINDING, [], [issue({ line: 9 + LINE_TOLERANCE })])?.line, 9 + LINE_TOLERANCE);
  assert.equal(matchOriginal(FINDING, [], [issue({ line: 9 + LINE_TOLERANCE + 1 })]), null);
  assert.equal(matchOriginal(FINDING, [], [issue({ line: 15 }), issue({ key: "near", line: 8 })])?.key, "near");
});

test("newSecurityIssues ignores moved issues and reports extra ones", () => {
  const base = [issue(), issue({ key: "H", type: "SECURITY_HOTSPOT", rule: "javascript:S4790", file: "a.js", line: 3, message: "hash" })];
  const branch = [
    issue({ key: "moved", line: 12 }),
    issue({ key: "H2", type: "SECURITY_HOTSPOT", rule: "javascript:S4790", file: "a.js", line: 4, message: "hash" }),
    issue({ key: "extra", line: 20, message: "another one" }),
    issue({ key: "typed", type: "SECURITY_HOTSPOT", line: 9 }),
  ];
  assert.deepEqual(newSecurityIssues(base, branch).map((i) => i.key), ["extra", "typed"]);
});

test("newSecurityIssues prefers the base issue with the same message", () => {
  const base = [issue({ key: "b-a", line: 9, message: "A" }), issue({ key: "b-b", line: 50, message: "B" })];
  const branch = [issue({ key: "n-b", line: 10, message: "B" }), issue({ key: "n-c", line: 11, message: "C" })];
  // n-b takes b-b (same message) even though b-a is closer; n-c then takes b-a. Nothing is new.
  assert.deepEqual(newSecurityIssues(base, branch), []);
});

const okGate = { status: "OK" as const, conditions: [] };
const evidence = (over: Partial<Parameters<typeof buildEvidence>[0]> = {}) =>
  buildEvidence({ finding: FINDING, branch: "fix/e2e-greet-s2076", commit: "abc1234", analysisTaskId: "T1", base: [issue()], branchIssues: [], gate: okGate, dashboardUrl: null, ...over });

test("a fix SonarQube confirms produces no failures", () => {
  const e = evidence();
  assert.equal(e.original_still_present, null);
  assert.deepEqual(e.new_security_issues, []);
  assert.deepEqual(sonarFailures(e), []);
});

test("each Sonar problem becomes its own failure reason", () => {
  assert.match(sonarFailures(evidence({ branchIssues: [issue({ line: 11 })] }))[0]!, /still reports javascript:S2076 in src\/routes\/greet.js:11/);
  const added = sonarFailures(evidence({ branchIssues: [issue({ key: "n", type: "SECURITY_HOTSPOT", rule: "javascript:S5332", file: "b.js", line: 2 })] }));
  assert.deepEqual(added, ["fix adds hotspot javascript:S5332 in b.js:2"]);
  const gate = evidence({
    gate: { status: "ERROR", conditions: [{ metric: "new_security_rating", status: "ERROR", actual: "5", threshold: "1" }, { metric: "x", status: "OK", actual: "0", threshold: "1" }] },
  });
  assert.equal(gate.failed_conditions.length, 1);
  assert.deepEqual(sonarFailures(gate), ["quality gate ERROR: new_security_rating=5 (limit 1)"]);
  assert.deepEqual(sonarFailures(evidence({ gate: { status: "NONE", conditions: [] } })), ["no quality gate result for the branch"]);
});

test("an original issue Sonar only sees on the branch is reported once, not also as new", () => {
  const e = evidence({ base: [], branchIssues: [issue({ line: 10 })] });
  assert.equal(e.original_still_present?.line, 10);
  assert.deepEqual(e.new_security_issues, []);
  assert.equal(sonarFailures(e).length, 1);
});
