import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS } from "../src/contracts.ts";
import { REDACTED, RUN_LOG_FIELDS, RunLog, clock, redact, secretValues } from "../src/runlog.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "nw-runlog-"));
  dirs.push(d);
  return d;
}

const lines = (path: string): string[] => readFileSync(path, "utf8").split("\n").filter((l) => l !== "");

test("C2 two writers on one run append; earlier lines stay intact and every line has all 11 fields", () => {
  const dir = tmp();
  const a = new RunLog({ dir, runId: "run-7", now: () => new Date("2026-12-18T03:12:00Z"), env: {} });
  a.write({ agent: "hunter", finding_id: "F1", step: "1 of 6", action: "pick", result: "queued" });
  a.write({ agent: "validator", finding_id: "F1", step: "2 of 6", action: "validate", result: "confirmed", duration_ms: 12 });
  const before = readFileSync(a.jsonlPath, "utf8");

  // A second writer (a later process for the same run) opens the same files and appends.
  const b = new RunLog({ dir, runId: "run-7", now: () => new Date("2026-12-18T03:40:00Z"), env: {} });
  b.write({ agent: "system", finding_id: "F1", step: "4 of 6", action: "resume", result: "ok" }, "picked up again from step 4 of 6");
  b.write({ agent: "fixer(tirion)", finding_id: "F1", step: "3 of 6", action: "fix", result: "ok", tokens_in: 1200, tokens_out: 80, cost: 0.025 });

  const after = readFileSync(b.jsonlPath, "utf8");
  assert.ok(after.startsWith(before), "earlier lines are untouched");
  const parsed = lines(b.jsonlPath).map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(parsed.length, 4);
  for (const e of parsed) {
    assert.deepEqual(Object.keys(e), [...RUN_LOG_FIELDS]);
    assert.match(String(e.ts), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(e.run_id, "run-7");
    assert.ok((AGENTS as readonly string[]).includes(String(e.agent)));
    assert.match(String(e.step), /^\d+ of \d+$/);
    for (const f of ["tokens_in", "tokens_out", "cost", "duration_ms"]) assert.equal(typeof e[f], "number");
  }
  assert.deepEqual(parsed[3], {
    ts: "2026-12-18T03:40:00.000Z",
    run_id: "run-7",
    agent: "fixer(tirion)",
    finding_id: "F1",
    step: "3 of 6",
    action: "fix",
    result: "ok",
    tokens_in: 1200,
    tokens_out: 80,
    cost: 0.025,
    duration_ms: 0,
  });

  const human = lines(a.humanPath);
  assert.equal(human.length, 4);
  assert.equal(human[0], "03:12 hunter pick F1 (step 1 of 6): queued");
  assert.equal(human[2], "03:40 system picked up again from step 4 of 6");
});

test("C2 the files are only appended: an existing log from an earlier run is kept", () => {
  const dir = tmp();
  writeFileSync(join(dir, "night-shift.log"), "02:00 system earlier night\n");
  writeFileSync(join(dir, "run-8.jsonl"), '{"earlier":true}\n');
  const log = new RunLog({ dir, runId: "run-8", env: {} });
  log.write({ agent: "system", finding_id: "-", step: "1 of 1", action: "start", result: "ok" });
  assert.equal(lines(log.humanPath)[0], "02:00 system earlier night");
  assert.equal(lines(log.jsonlPath)[0], '{"earlier":true}');
  assert.equal(lines(log.jsonlPath).length, 2);
});

test("C2 secrets are redacted before they are written: env values and token patterns", () => {
  const dir = tmp();
  const env = {
    FOO_TOKEN: "foo-token-value-123",
    SONAR_TOKEN: "squ_0123456789abcdef",
    GITHUB_TOKEN: "gho_shortenough_but_long",
    OPENAI_API_KEY: "plainkeyvalue99",
    WEBHOOK_SECRET: "whsec-zzzzzzzz",
    SHORT_KEY: "abc",
    PATH: "/usr/bin:/bin",
  };
  const log = new RunLog({ dir, runId: "run-9", env });
  const ghp = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const pat = "github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnop";
  const sk = "sk-" + "proj-abcdefghijklmnop0123";
  const text = [
    `token foo-token-value-123 and squ_0123456789abcdef`,
    `gh gho_shortenough_but_long key plainkeyvalue99 hook whsec-zzzzzzzz`,
    `literal ${ghp} ${pat} ${sk}`,
    "Authorization: Bearer eyJhbGciOi.payload.sig",
    "short abc stays; task-list stays; /usr/bin stays",
  ].join(" | ");
  log.write({ agent: "fixer(tirion)", finding_id: "F-foo-token-value-123", step: "3 of 6", action: "fix", result: text });

  const raw = readFileSync(log.jsonlPath, "utf8") + readFileSync(log.humanPath, "utf8");
  for (const secret of [...Object.values(env).filter((v) => v.length >= 8 && v !== env.PATH), ghp, pat, sk, "eyJhbGciOi.payload.sig"]) {
    assert.ok(!raw.includes(secret), `leaked ${secret.slice(0, 6)}...`);
  }
  const e = JSON.parse(lines(log.jsonlPath)[0]) as { result: string; finding_id: string };
  assert.equal(e.finding_id, `F-${REDACTED}`);
  assert.match(e.result, /Bearer \[REDACTED\]/);
  assert.match(e.result, /short abc stays; task-list stays; \/usr\/bin stays/);
});

test("the public SonarCloud project keys are not treated as secrets; other *_KEY values still are", () => {
  const env = { SONAR_PROJECT_KEY: "ujj14kal_nightwatch-target", SONAR_VERIFY_PROJECT_KEY: "ujj14kal_nightwatch-target-verify", MODEL_API_KEY: "model-key-value-123" };
  assert.deepEqual(secretValues(env), ["model-key-value-123"]);
  assert.equal(redact("project ujj14kal_nightwatch-target key model-key-value-123", env), `project ujj14kal_nightwatch-target key ${REDACTED}`);
});

test("a verify project dashboard link survives redaction", () => {
  const url = "https://sonarcloud.io/dashboard?id=ujj14kal_nightwatch-target-verify";
  assert.equal(redact(url, { SONAR_VERIFY_PROJECT_KEY: "ujj14kal_nightwatch-target-verify" }), url);
});

test("redact() and secretValues() work on their own", () => {
  assert.deepEqual(secretValues({ A_TOKEN: "12345678", B_KEY: "1234567", C_secret: "abcdefghij", NAME: "longervalue" }), ["abcdefghij", "12345678"]);
  assert.equal(redact("x ghp_abc123 y", {}), `x ${REDACTED} y`);
  assert.equal(redact("nothing to hide", {}), "nothing to hide");
  assert.equal(clock(new Date("2026-12-18T23:05:59Z")), "23:05");
});
