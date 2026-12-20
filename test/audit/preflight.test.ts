import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSonarAccess } from "../../src/audit/preflight.ts";

const TOKEN = "sqa_preflight_secret_value_99";
const sonar = (over: Record<string, unknown> = {}) => ({
  hostUrl: "https://sonarcloud.io",
  token: TOKEN,
  organization: "ujj14kal",
  projectKey: "ujj14kal_nightwatch-target",
  scanner: "sonar-scanner-npm",
  taskTimeoutMs: 1000,
  ...over,
});

/** A fetch that answers by path and records each request's URL and Authorization header. */
function fakeFetch(answers: Record<string, unknown>, calls: string[] = []) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    calls.push(`${u.pathname}${u.search} ${(init?.headers as Record<string, string>)?.authorization ?? ""}`);
    const body = answers[u.pathname];
    if (body instanceof Error) throw body;
    if (body === undefined) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(body), { status: 200 });
  };
}

test("credentials travel in the header only; authentication does not confirm project permissions", async () => {
  const calls: string[] = [];
  const r = await checkSonarAccess(sonar(), fakeFetch({ "/api/authentication/validate": { valid: true } }, calls));
  assert.equal(r.problem, null);
  assert.match(r.note ?? "", /permission is not verified/);
  assert.deepEqual(calls, [`/api/authentication/validate Bearer ${TOKEN}`]);
});

test("malformed authentication responses never grant access", async () => {
  const r = await checkSonarAccess(sonar(), fakeFetch({ "/api/authentication/validate": { valid: "true" } }));
  assert.match(r.problem ?? "", /not valid/);
  assert.equal(r.note, null);
});

test("an invalid token is a problem", async () => {
  const r = await checkSonarAccess(sonar(), fakeFetch({ "/api/authentication/validate": { valid: false } }));
  assert.match(r.problem ?? "", /SONAR_TOKEN is not valid/);
});

test("network or server errors are only a note, with the token scrubbed", async () => {
  const r = await checkSonarAccess(sonar(), fakeFetch({ "/api/authentication/validate": new Error(`socket closed for ${TOKEN}`) }));
  assert.equal(r.problem, null);
  assert.match(r.note ?? "", /could not finish/);
  assert.ok(!(r.note ?? "").includes(TOKEN));
  const http = await checkSonarAccess(sonar(), fakeFetch({}));
  assert.equal(http.problem, null);
  assert.match(http.note ?? "", /HTTP 404/);
});

test("no token, no organization or a self-hosted server: nothing is checked", async () => {
  const calls: string[] = [];
  const f = fakeFetch({}, calls);
  for (const s of [sonar({ token: null }), sonar({ organization: null }), sonar({ hostUrl: "https://sonar.example.com" })]) {
    assert.deepEqual(await checkSonarAccess(s, f), { problem: null, note: null });
  }
  assert.deepEqual(calls, []);
});
