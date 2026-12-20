import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpError, buildUrl, requestJson } from "../../src/audit/http.ts";
import { FakeHttp } from "./fake-http.ts";

const BASE = "https://sonarcloud.io";
const TOKEN = "sqa_very_secret_token";

test("buildUrl joins paths and drops empty query values", () => {
  assert.equal(
    buildUrl("https://sonarcloud.io/", "/api/issues/search", { rules: "javascript:S2076", branch: "fix/a b", page: 1, x: undefined, y: null }),
    "https://sonarcloud.io/api/issues/search?rules=javascript%3AS2076&branch=fix%2Fa+b&page=1",
  );
});

test("GET sends a Bearer token and returns parsed JSON", async () => {
  const http = new FakeHttp().on("GET", "/api/qualitygates/project_status", { json: { projectStatus: { status: "OK" } } });
  const body = await requestJson<{ projectStatus: { status: string } }>(http.fetch, BASE, "api/qualitygates/project_status", {
    token: TOKEN,
    query: { projectKey: "p", branch: "fix/x" },
  });
  assert.equal(body.projectStatus.status, "OK");
  assert.equal(http.calls.length, 1);
  const call = http.calls[0]!;
  assert.equal(call.method, "GET");
  assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(call.url.searchParams.get("branch"), "fix/x");
});

test("POST sends a JSON body; no token means no authorization header", async () => {
  const http = new FakeHttp().on("POST", /^\/repos\/[^/]+\/[^/]+\/pulls$/, (c) => ({ status: 201, json: { number: 7, echo: c.body } }));
  const body = await requestJson<{ number: number; echo: unknown }>(http.fetch, "https://api.github.com", "/repos/o/r/pulls", {
    method: "POST",
    body: { head: "fix/x", base: "main", draft: true },
  });
  assert.equal(body.number, 7);
  assert.deepEqual(body.echo, { head: "fix/x", base: "main", draft: true });
  assert.equal(http.calls[0]!.headers["content-type"], "application/json");
  assert.equal(http.calls[0]!.headers.authorization, undefined);
});

test("an empty 204 body returns null", async () => {
  const http = new FakeHttp().on("DELETE", "/x", { status: 204 });
  assert.equal(await requestJson(http.fetch, BASE, "x", { method: "DELETE" }), null);
});

test("HTTP errors carry the status and never the token", async () => {
  const http = new FakeHttp().on("GET", "/api/ce/task", { status: 401, text: `bad token ${TOKEN}` });
  await assert.rejects(
    requestJson(http.fetch, BASE, "api/ce/task", { token: TOKEN }),
    (e: unknown) => e instanceof HttpError && e.status === 401 && !e.message.includes(TOKEN) && e.message.includes("[REDACTED]"),
  );
});

test("an unmatched route is a 404, not a hang", async () => {
  const http = new FakeHttp();
  await assert.rejects(requestJson(http.fetch, BASE, "api/nothing"), (e: unknown) => e instanceof HttpError && e.status === 404);
});

test("network failures and non-JSON bodies become HttpError with status null", async () => {
  const boom = async (): Promise<Response> => {
    throw new TypeError(`connect failed for ${TOKEN}`);
  };
  await assert.rejects(
    requestJson(boom, BASE, "x", { token: TOKEN }),
    (e: unknown) => e instanceof HttpError && e.status === null && !e.message.includes(TOKEN),
  );
  const http = new FakeHttp().on("GET", "/html", { text: "<html>login</html>" });
  await assert.rejects(requestJson(http.fetch, BASE, "html"), (e: unknown) => e instanceof HttpError && e.status === null && /not JSON/.test(e.message));
});

test("a request that outlives its timeout is aborted", async () => {
  const slow = (_url: string, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      // AbortSignal.timeout() is intentionally unref'ed; keep this mocked request alive until abort.
      const keepAlive = setTimeout(() => {}, 1_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal?.reason);
      }, { once: true });
    });
  await assert.rejects(requestJson(slow, BASE, "x", { timeoutMs: 20 }), (e: unknown) => e instanceof HttpError && /TimeoutError/.test(e.message));
});
