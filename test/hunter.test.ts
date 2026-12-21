// The live SonarCloud Hunter (src/hunter.ts) against a scripted fetch: no network.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike } from "../src/audit/http.ts";
import { parseEffort } from "../src/ingest.ts";
import type { FindingRecord } from "../src/contracts.ts";
import { assertUsableHunt, backoffDelay, formatHunt, hunt, isProjectKey, isTransient, sortFindings, writeQueue } from "../src/hunter.ts";
import type { HuntResult } from "../src/hunter.ts";
import { HttpError } from "../src/audit/http.ts";
import { FakeHttp } from "./audit/fake-http.ts";

const SECRET = "sqa_hunter_secret_token_77";
const KEY = "org_proj";
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "nw-hunter-"));
  dirs.push(d);
  return d;
};

const issue = (key: string, severity: string, effort: string | undefined, line = 1) => ({
  key,
  rule: "javascript:S2076",
  severity,
  component: `${KEY}:src/a.js`,
  line,
  textRange: { startLine: line, endLine: line, startOffset: 0, endOffset: 5 },
  status: "OPEN",
  message: `issue ${key}`,
  type: "VULNERABILITY",
  ...(effort ? { effort } : {}),
});
const hotspot = (key: string, probability: string) => ({
  key,
  component: `${KEY}:src/h.js`,
  securityCategory: "others",
  vulnerabilityProbability: probability,
  status: "TO_REVIEW",
  line: 4,
  message: `hotspot ${key}`,
  ruleKey: "javascript:S5122",
});

/** Pages `items` `per` at a time, honouring p, with paging.total like the real API. */
function pages(listField: string, items: unknown[], per: number) {
  return (call: { url: URL }) => {
    const p = Number(call.url.searchParams.get("p") ?? "1");
    return { json: { paging: { pageIndex: p, pageSize: per, total: items.length }, [listField]: items.slice((p - 1) * per, p * per) } };
  };
}

const noSleep = async (): Promise<void> => {};

test("all pages of open vulnerabilities and TO_REVIEW hotspots are fetched with the documented parameters", async () => {
  const http = new FakeHttp()
    .on("GET", "/api/issues/search", pages("issues", [issue("I1", "MAJOR", "5min"), issue("I2", "MINOR", "5min"), issue("I3", "BLOCKER", "1h")], 2))
    .on("GET", "/api/hotspots/search", pages("hotspots", [hotspot("H1", "LOW"), hotspot("H2", "HIGH")], 1));
  const r = await hunt({ projectKey: KEY, hostUrl: "https://sonar.test/", fetch: http.fetch, sleep: noSleep });
  const iss = http.callsTo("/api/issues/search");
  assert.deepEqual(iss.map((c) => c.url.searchParams.get("p")), ["1", "2"]);
  for (const c of iss) {
    assert.equal(c.url.searchParams.get("componentKeys"), KEY);
    assert.equal(c.url.searchParams.get("types"), "VULNERABILITY");
    assert.equal(c.url.searchParams.get("resolved"), "false");
    assert.equal(c.url.searchParams.get("ps"), "500");
    assert.equal(c.url.host, "sonar.test");
  }
  const hs = http.callsTo("/api/hotspots/search");
  assert.deepEqual(hs.map((c) => c.url.searchParams.get("p")), ["1", "2"]);
  for (const c of hs) {
    assert.equal(c.url.searchParams.get("projectKey"), KEY);
    assert.equal(c.url.searchParams.get("status"), "TO_REVIEW");
  }
  assert.deepEqual(r.fetched, { vulnerabilities: 3, hotspots: 2 });
  assert.equal(r.complete, true);
  assert.equal(r.queue.length, 5);
  assert.equal(http.calls.some((c) => "authorization" in c.headers), false, "no token, no Authorization header");
});

test("queue order: severity first (hotspots mapped HIGH->CRITICAL, MEDIUM->MAJOR, LOW->MINOR), then smallest effort, unknown last", async () => {
  const http = new FakeHttp()
    .on("GET", "/api/issues/search", pages("issues", [issue("maj-slow", "MAJOR", "2h"), issue("maj-noeffort", "MAJOR", undefined), issue("maj-fast", "MAJOR", "10min"), issue("blk", "BLOCKER", "1h5min")], 500))
    .on("GET", "/api/hotspots/search", pages("hotspots", [hotspot("hs-low", "LOW"), hotspot("hs-high", "HIGH"), hotspot("hs-med", "MEDIUM")], 100));
  const r = await hunt({ projectKey: KEY, fetch: http.fetch, sleep: noSleep });
  assert.deepEqual(r.queue.map((f) => f.key), ["blk", "hs-high", "maj-fast", "maj-slow", "maj-noeffort", "hs-med", "hs-low"]);
  // maj-noeffort and hs-med both have no effort: the file decides (src/a.js before src/h.js).
  const sev = Object.fromEntries(r.queue.map((f) => [f.key, f.severity]));
  assert.equal(sev["hs-high"], "CRITICAL");
  assert.equal(sev["hs-med"], "MAJOR");
  assert.equal(sev["hs-low"], "MINOR");
  const blk = r.queue[0] as FindingRecord;
  assert.equal(blk.effort_min, 65);
  assert.equal(blk.file, "src/a.js");
  assert.equal(blk.message, "issue blk");
  assert.equal(r.queue.find((f) => f.key === "hs-high")?.security_category, "others");
  assert.equal(r.queue.find((f) => f.key === "hs-high")?.type, "SECURITY_HOTSPOT");
});

test("zero findings: an empty queue, complete, and the summary says so", async () => {
  const http = new FakeHttp()
    .on("GET", "/api/issues/search", { json: { paging: { pageIndex: 1, pageSize: 500, total: 0 }, issues: [] } })
    .on("GET", "/api/hotspots/search", { json: { paging: { pageIndex: 1, pageSize: 100, total: 0 }, hotspots: [] } });
  const r = await hunt({ projectKey: KEY, fetch: http.fetch, sleep: noSleep });
  assert.deepEqual(r.queue, []);
  assert.equal(r.complete, true);
  assert.equal(http.calls.length, 2);
  assert.ok(formatHunt(r).includes("queue empty: nothing to fix"));
});

test("transient errors (network, 429, 5xx) are retried with exponential backoff up to the cap", async () => {
  let n = 0;
  const http = new FakeHttp()
    .on("GET", "/api/issues/search", () => {
      n++;
      if (n === 1) return { status: 503, text: "busy" };
      if (n === 2) return { status: 429, text: "slow down" };
      return pages("issues", [issue("I1", "CRITICAL", "5min")], 500)({ url: new URL("https://x/?p=1") });
    })
    .on("GET", "/api/hotspots/search", pages("hotspots", [], 100));
  let networkFailures = 1;
  const flaky: FetchLike = async (url, init) => {
    if (url.includes("hotspots") && networkFailures-- > 0) throw new TypeError("fetch failed");
    return http.fetch(url, init);
  };
  const sleeps: number[] = [];
  const logs: string[] = [];
  const r = await hunt({
    projectKey: KEY,
    fetch: flaky,
    retry: { retries: 3, baseMs: 100, capMs: 150 },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (l) => logs.push(l),
  });
  assert.equal(r.complete, true);
  assert.equal(r.queue.length, 1);
  assert.deepEqual(sleeps, [100, 150, 100], "100, then 200 capped at 150; the hotspot call starts again at 100");
  assert.equal(logs.length, 3);
  assert.equal(backoffDelay(10, { retries: 9, baseMs: 1000, capMs: 30_000 }), 30_000);
  assert.equal(isTransient(new HttpError("x", 500, "u")), true);
  assert.equal(isTransient(new HttpError("x", null, "u")), true);
  assert.equal(isTransient(new HttpError("x", 404, "u")), false);
  assert.equal(isTransient(new Error("x")), false);
});

test("an endpoint that keeps failing is logged after the last retry and the rest of the fetch goes on", async () => {
  const http = new FakeHttp()
    .on("GET", "/api/issues/search", { status: 502, text: `bad gateway, token=${SECRET}` })
    .on("GET", "/api/hotspots/search", pages("hotspots", [hotspot("H1", "HIGH")], 100));
  const logs: string[] = [];
  const sleeps: number[] = [];
  const r = await hunt({
    projectKey: KEY,
    token: SECRET,
    fetch: http.fetch,
    retry: { retries: 2, baseMs: 10, capMs: 1000 },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (l) => logs.push(l),
  });
  assert.equal(http.callsTo("/api/issues/search").length, 3, "first try plus 2 retries");
  assert.deepEqual(sleeps, [10, 20]);
  assert.equal(r.complete, false);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0] ?? "", /api\/issues\/search page 1 failed, continuing/);
  assert.deepEqual(r.queue.map((f) => f.key), ["H1"], "the hotspots still arrived");
  for (const c of http.calls) assert.equal(c.headers.authorization, `Bearer ${SECRET}`);
  const text = [...logs, ...r.errors, ...formatHunt(r), JSON.stringify(r)].join("\n");
  assert.ok(!text.includes(SECRET), "the token never reaches a log line, error or the saved queue");
});

test("incomplete live hunts are rejected even when one endpoint returned findings", async () => {
  const partial: HuntResult = {
    project_key: KEY, host_url: "https://sonar.test", fetched_at: new Date(0).toISOString(), complete: false,
    errors: ["GET api/issues/search page 1 failed"], fetched: { vulnerabilities: 0, hotspots: 1 },
    queue: [], rejected: [], rewrittenKeys: [], notes: [],
  };
  assert.throws(() => assertUsableHunt(partial), /incomplete.*partial queue/i);
});

test("all rejected live findings are rejected before Omega can start", () => {
  const rejected: HuntResult = {
    project_key: KEY, host_url: "https://sonar.test", fetched_at: new Date(0).toISOString(), complete: true,
    errors: [], fetched: { vulnerabilities: 1, hotspots: 0 }, queue: [],
    rejected: [{ index: 0, key: "bad", reason: "unsupported record" }], rewrittenKeys: [], notes: [],
  };
  assert.throws(() => assertUsableHunt(rejected), /all 1 fetched.*rejected.*Omega will not start/i);
});

test("a client error (401) is not retried", async () => {
  const http = new FakeHttp().on("GET", "/api/issues/search", { status: 401, text: "no" }).on("GET", "/api/hotspots/search", { status: 401, text: "no" });
  const r = await hunt({ projectKey: KEY, fetch: http.fetch, sleep: noSleep });
  assert.equal(http.calls.length, 2);
  assert.equal(r.errors.length, 2);
  assert.deepEqual(r.queue, []);
});

test("every call carries a timeout signal", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const http = new FakeHttp().on("GET", "/api/issues/search", pages("issues", [], 500)).on("GET", "/api/hotspots/search", pages("hotspots", [], 100));
  await hunt({
    projectKey: KEY,
    timeoutMs: 1234,
    fetch: async (url, init) => {
      signals.push(init?.signal);
      return http.fetch(url, init);
    },
    sleep: noSleep,
  });
  assert.equal(signals.length, 2);
  assert.ok(signals.every((s) => s instanceof AbortSignal));
});

test("the queue is saved atomically under the state folder before any fixing", async () => {
  const d = tmp();
  const http = new FakeHttp().on("GET", "/api/issues/search", pages("issues", [issue("I1", "MAJOR", "5min")], 500)).on("GET", "/api/hotspots/search", pages("hotspots", [], 100));
  const r = await hunt({ projectKey: KEY, fetch: http.fetch, sleep: noSleep });
  const path = writeQueue(join(d, "state"), r);
  assert.equal(path, join(d, "state", "sonar-queue.json"));
  const saved = JSON.parse(readFileSync(path, "utf8")) as { queue: FindingRecord[]; project_key: string };
  assert.equal(saved.project_key, KEY);
  assert.deepEqual(saved.queue.map((f) => f.key), ["I1"]);
  assert.deepEqual(readdirSync(join(d, "state")), ["sonar-queue.json"], "no temp file left behind");
  assert.throws(() => writeQueue("/etc/nightwatch-state", r), /outside the allowed folders/);
  assert.equal(existsSync("/etc/nightwatch-state"), false);
});

test("project keys and effort strings are checked without regex backtracking", async () => {
  assert.equal(isProjectKey("ujj14kal_nightwatch-target"), true);
  assert.equal(isProjectKey("com.acme:app"), true);
  assert.equal(isProjectKey("a b"), false);
  assert.equal(isProjectKey("x&ps=1"), false);
  assert.equal(isProjectKey(""), false);
  await assert.rejects(hunt({ projectKey: "a/b", fetch: new FakeHttp().fetch }), /project key/);
  assert.equal(parseEffort("2h1min"), 121);
  assert.equal(parseEffort("15min"), 15);
  assert.equal(parseEffort("3h"), 180);
  assert.equal(parseEffort("3d"), null);
  assert.equal(parseEffort("min"), null);
  assert.equal(parseEffort("1min2h"), null);
  assert.equal(parseEffort(`${"1".repeat(50)}min`), null);
});

test("sortFindings is stable on file, line and key for equal severity and effort", () => {
  const f = (key: string, file: string, line: number): FindingRecord => ({ key, rule: "r", type: "VULNERABILITY", severity: "MAJOR", file, line_range: { start: line, end: line }, message: "m", effort_min: 5 });
  assert.deepEqual(sortFindings([f("c", "b.js", 1), f("b", "a.js", 9), f("a", "a.js", 2)]).map((x) => x.key), ["a", "b", "c"]);
});
