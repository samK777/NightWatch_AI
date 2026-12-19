import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  ConfigError,
  DEFAULTS,
  ENV_KEYS,
  describeConfig,
  isSonarCloud,
  loadAuditConfig,
  loadDotEnv,
  missingForLiveSonar,
  parseRepo,
  prMode,
} from "../../src/audit/config.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "nw-audit-config-"));
  dirs.push(d);
  return d;
}

const FULL = {
  SONAR_HOST_URL: "https://sonarcloud.io/",
  SONAR_TOKEN: "sqa_secret_token_123",
  SONAR_ORGANIZATION: "ujj14kal",
  SONAR_PROJECT_KEY: "ujj14kal_nightwatch-target",
  SONAR_TASK_TIMEOUT_MS: "60000",
  GITHUB_TOKEN: "github_pat_secret_456",
  GITHUB_REPO: "ujj14kal/nightwatch-target",
  GITHUB_BASE_BRANCH: "develop",
};

test("defaults apply when nothing is set; missing tokens are not errors", () => {
  const cfg = loadAuditConfig({});
  assert.equal(cfg.sonar.hostUrl, DEFAULTS.SONAR_HOST_URL);
  assert.equal(cfg.sonar.token, null);
  assert.equal(cfg.sonar.scanner, "sonar-scanner-npm");
  assert.equal(cfg.sonar.taskTimeoutMs, 300_000);
  assert.equal(cfg.github.apiUrl, "https://api.github.com");
  assert.equal(cfg.github.repo, null);
  assert.equal(cfg.github.baseBranch, "main");
  assert.equal(cfg.reportsDir, "reports");
  assert.equal(cfg.proposalsDir, "proposals");
  assert.deepEqual(missingForLiveSonar(cfg), ["SONAR_TOKEN", "SONAR_PROJECT_KEY", "SONAR_ORGANIZATION"]);
  assert.equal(prMode(cfg), "local_proposal");
});

test("a full environment is parsed, trailing slashes trimmed, live mode reported", () => {
  const cfg = loadAuditConfig(FULL);
  assert.equal(cfg.sonar.hostUrl, "https://sonarcloud.io");
  assert.equal(cfg.sonar.projectKey, "ujj14kal_nightwatch-target");
  assert.equal(cfg.sonar.taskTimeoutMs, 60_000);
  assert.deepEqual(cfg.github.repo, { owner: "ujj14kal", name: "nightwatch-target" });
  assert.equal(cfg.github.baseBranch, "develop");
  assert.deepEqual(missingForLiveSonar(cfg), []);
  assert.equal(prMode(cfg), "draft_pr");
});

test("empty and whitespace values count as unset", () => {
  const cfg = loadAuditConfig({ SONAR_TOKEN: "  ", GITHUB_REPO: "", SONAR_TASK_TIMEOUT_MS: "" });
  assert.equal(cfg.sonar.token, null);
  assert.equal(cfg.github.repo, null);
  assert.equal(cfg.sonar.taskTimeoutMs, 300_000);
});

test("malformed values throw ConfigError naming the variable", () => {
  const cases: Array<[Record<string, string>, string]> = [
    [{ SONAR_HOST_URL: "not a url" }, "SONAR_HOST_URL"],
    [{ SONAR_HOST_URL: "ftp://sonar.example" }, "SONAR_HOST_URL"],
    [{ GITHUB_API_URL: "file:///etc/passwd" }, "GITHUB_API_URL"],
    [{ SONAR_TASK_TIMEOUT_MS: "-5" }, "SONAR_TASK_TIMEOUT_MS"],
    [{ SONAR_TASK_TIMEOUT_MS: "1.5" }, "SONAR_TASK_TIMEOUT_MS"],
    [{ SONAR_TASK_TIMEOUT_MS: "0" }, "SONAR_TASK_TIMEOUT_MS"],
    [{ SONAR_TASK_TIMEOUT_MS: "99999999999999999999" }, "SONAR_TASK_TIMEOUT_MS"],
    [{ GITHUB_REPO: "nightwatch-target" }, "GITHUB_REPO"],
    [{ GITHUB_REPO: "a/b/c" }, "GITHUB_REPO"],
    [{ GITHUB_REPO: "owner/.." }, "GITHUB_REPO"],
    [{ GITHUB_REPO: "https://github.com/owner/repo" }, "GITHUB_REPO"],
  ];
  for (const [env, key] of cases) {
    assert.throws(
      () => loadAuditConfig(env),
      (e: unknown) => e instanceof ConfigError && e.key === key,
      `${JSON.stringify(env)} should fail on ${key}`,
    );
  }
});

test("parseRepo accepts usual owner/repo names", () => {
  assert.deepEqual(parseRepo("samK777/NightWatch_AI"), { owner: "samK777", name: "NightWatch_AI" });
  assert.deepEqual(parseRepo(" my-org/web.app "), { owner: "my-org", name: "web.app" });
});

test("SONAR_ORGANIZATION is required on SonarCloud only", () => {
  const selfHosted = loadAuditConfig({ SONAR_HOST_URL: "https://sonar.internal:9000", SONAR_TOKEN: "t0ken-value", SONAR_PROJECT_KEY: "p" });
  assert.deepEqual(missingForLiveSonar(selfHosted), []);
  assert.equal(isSonarCloud("https://sonarcloud.io"), true);
  assert.equal(isSonarCloud("https://api.sonarcloud.io"), true);
  assert.equal(isSonarCloud("https://evilsonarcloud.io"), false);
  assert.equal(isSonarCloud("https://sonarcloud.io.example.com"), false);
});

test("a token without a repo still writes local proposals", () => {
  assert.equal(prMode(loadAuditConfig({ GITHUB_TOKEN: "github_pat_x" })), "local_proposal");
  assert.match(describeConfig(loadAuditConfig({ GITHUB_TOKEN: "github_pat_x" })), /no GITHUB_REPO/);
});

test("describeConfig never contains a token", () => {
  const full = describeConfig(loadAuditConfig(FULL));
  assert.match(full, /sonar: live \(ujj14kal_nightwatch-target/);
  assert.match(full, /draft PRs on ujj14kal\/nightwatch-target against develop/);
  assert.ok(!full.includes(FULL.SONAR_TOKEN) && !full.includes(FULL.GITHUB_TOKEN));
  assert.match(describeConfig(loadAuditConfig({})), /missing SONAR_TOKEN.*local proposals in proposals \(no GITHUB_TOKEN\)/);
});

test("loadDotEnv fills unset or empty variables and never overrides set ones", () => {
  const dir = tmp();
  const file = join(dir, ".env");
  writeFileSync(file, "# comment\nSONAR_TOKEN=from-file\nGITHUB_REPO=o/r\nSONAR_PROJECT_KEY=file-key\nGITHUB_TOKEN=\n");
  const env: NodeJS.ProcessEnv = { SONAR_PROJECT_KEY: "shell-key", GITHUB_REPO: "" };
  const applied = loadDotEnv(file, env);
  assert.deepEqual(applied.sort(), ["GITHUB_REPO", "GITHUB_TOKEN", "SONAR_TOKEN"]);
  assert.equal(env.SONAR_TOKEN, "from-file");
  assert.equal(env.SONAR_PROJECT_KEY, "shell-key");
  assert.equal(env.GITHUB_REPO, "o/r");
  assert.equal(loadAuditConfig(env).github.token, null, "an empty value in .env stays unset");
});

test("loadDotEnv with no file does nothing", () => {
  const env: NodeJS.ProcessEnv = {};
  assert.deepEqual(loadDotEnv(join(tmp(), ".env"), env), []);
  assert.deepEqual(env, {});
});

test(".env.example lists exactly the variables the stage reads, holds no secrets and loads cleanly", () => {
  const example = parseEnv(readFileSync(join(import.meta.dirname, "..", "..", ".env.example"), "utf8"));
  assert.deepEqual(Object.keys(example).sort(), [...ENV_KEYS].sort());
  assert.equal(example.SONAR_TOKEN, "");
  assert.equal(example.GITHUB_TOKEN, "");
  const cfg = loadAuditConfig(example);
  assert.equal(cfg.sonar.hostUrl, DEFAULTS.SONAR_HOST_URL);
  assert.equal(prMode(cfg), "local_proposal");
});
