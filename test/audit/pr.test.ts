import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FindingRecord, FindingState, ResultRecord } from "../../src/contracts.ts";
import type { RemediationHandoff } from "../../src/remediation.ts";
import { readFindingState, statePath, writeJsonAtomic } from "../../src/remediation.ts";
import { loadAuditConfig } from "../../src/audit/config.ts";
import type { PrDeps } from "../../src/audit/pr.ts";
import { PR_STEP, PrError, buildProposal, defaultPush, defaultRemote, prRecordPath, pushEnv, runPr, webBase } from "../../src/audit/pr.ts";
import type { AuditDecision } from "../../src/audit/types.ts";
import { FakeHttp } from "./fake-http.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix = "nw-pr-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const RUN = "night-1";
const COMMIT = "3f9c2a1b7d4e5f60718293a4b5c6d7e8f9012345";
const BRANCH = "fix/e2e-greet-s2076";
const GH_TOKEN = "github_pat_test_secret_123456";
const FINDING: FindingRecord = {
  key: "e2e-greet-s2076",
  rule: "javascript:S2076",
  type: "VULNERABILITY",
  severity: "BLOCKER",
  file: "src/routes/greet.js",
  line_range: { start: 9, end: 9 },
  message: "Change this code to not construct the OS command from user-controlled data.",
  cwe: ["78"],
};

function rec(over: Partial<ResultRecord>): ResultRecord {
  return { ts: "2026-12-19T03:10:00.000Z", run_id: RUN, finding_id: FINDING.key, agent: "system", step: "4 of 4", outcome: "ok", next_status: "auditing", reason: "ok", tokens_in: 0, tokens_out: 0, cost: 0, duration_ms: 1, ...over };
}

const HANDOFF: RemediationHandoff = {
  finding_id: FINDING.key,
  status: "auditing",
  branch: BRANCH,
  commit: COMMIT,
  regression: { verdict: "PASS", reasons: [], summary: "PASS: 15 passed on BASE, 15 on BRANCH" },
  guard: { ok: true, violations: [] },
  results: [
    rec({ agent: "validator", step: "1 of 4", next_status: "fixing", reason: "reachable from src/app.js -> src/routes/greet.js" }),
    rec({ agent: "fixer(tirion)", step: "2 of 4", next_status: "testing", reason: "replaced exec with a fixed string | no shell" }),
    rec({}),
  ],
};

const DECISION: AuditDecision = {
  finding_id: FINDING.key,
  verdict: "pass",
  reasons: [],
  branch: BRANCH,
  commit: COMMIT,
  regression_summary: "PASS: 15 passed on BASE, 15 on BRANCH",
  sonar: {
    branch: BRANCH,
    commit: COMMIT,
    analysis_task_id: "T1",
    original_still_present: null,
    new_security_issues: [],
    quality_gate: "OK",
    failed_conditions: [],
    dashboard_url: "https://sonarcloud.io/dashboard?id=p&branch=fix%2Fe2e-greet-s2076",
  },
};

const liveCfg = (proposalsDir: string) =>
  loadAuditConfig({ GITHUB_TOKEN: GH_TOKEN, GITHUB_REPO: "ujj14kal/nightwatch-target", NIGHTWATCH_PROPOSALS_DIR: proposalsDir });
const localCfg = (proposalsDir: string) => loadAuditConfig({ NIGHTWATCH_PROPOSALS_DIR: proposalsDir });

interface Pushed {
  remote: string;
  branch: string;
  env: NodeJS.ProcessEnv;
}

interface Harness {
  stateDir: string;
  runsDir: string;
  proposalsDir: string;
  http: FakeHttp;
  pushes: Pushed[];
  deps: Partial<PrDeps>;
}

function harness(opts: { tip?: string; existing?: unknown[]; createStatus?: number; labelStatus?: number; pushError?: string } = {}): Harness {
  const h: Harness = { stateDir: tmp(), runsDir: tmp(), proposalsDir: join(tmp(), "proposals"), http: new FakeHttp(), pushes: [], deps: {} };
  h.http
    .on("GET", "/repos/ujj14kal/nightwatch-target/pulls", { json: opts.existing ?? [] })
    .on("POST", "/repos/ujj14kal/nightwatch-target/pulls", opts.createStatus
      ? { status: opts.createStatus, json: { message: "Validation Failed" } }
      : { status: 201, json: { number: 12, html_url: "https://github.com/ujj14kal/nightwatch-target/pull/12" } })
    .on("POST", "/repos/ujj14kal/nightwatch-target/issues/12/labels", opts.labelStatus ? { status: opts.labelStatus, json: { message: "no" } } : { json: [] });
  h.deps = {
    fetch: h.http.fetch,
    git: () => `${opts.tip ?? COMMIT}\n`,
    push: (_repo, remote, branch, env) => {
      if (opts.pushError) throw new PrError(opts.pushError);
      h.pushes.push({ remote, branch, env });
    },
    now: () => new Date("2026-12-19T03:30:00.000Z"),
  };
  const state: FindingState = {
    run_id: RUN, finding_id: FINDING.key, status: "auditing", branch: BRANCH, pr_url: null, attempts: 1, last_error: null,
    created_at: "2026-12-19T03:00:00.000Z", updated_at: "2026-12-19T03:20:00.000Z", restarts: 0,
  };
  writeJsonAtomic(statePath(h.stateDir, FINDING.key), state);
  return h;
}

const run = (h: Harness, cfg: ReturnType<typeof loadAuditConfig>, decision: AuditDecision = DECISION) =>
  runPr({ run_id: RUN, finding: FINDING, handoff: HANDOFF, decision }, { stateDir: h.stateDir, runsDir: h.runsDir, repoDir: "/repo", config: cfg, deps: h.deps, env: { GITHUB_TOKEN: GH_TOKEN } });

const logLines = (h: Harness): Array<Record<string, unknown>> =>
  readFileSync(join(h.runsDir, `${RUN}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

test("the proposal carries the finding, every check's evidence and labels, and no token", () => {
  const p = buildProposal({ run_id: RUN, finding: FINDING, handoff: HANDOFF, decision: DECISION }, liveCfg("p"), { GITHUB_TOKEN: GH_TOKEN });
  assert.equal(p.title, "[NightWatch] Fix blocker javascript:S2076 in src/routes/greet.js");
  assert.equal(p.head, BRANCH);
  assert.equal(p.base, "main");
  assert.equal(p.repo, "ujj14kal/nightwatch-target");
  assert.equal(p.draft, true);
  assert.deepEqual(p.labels, ["nightwatch", "security", "severity:blocker"]);
  for (const s of ["CWE-78", "line 9", "reachable from src/app.js", "replaced exec with a fixed string \\| no shell", "15 passed on BASE", "only the flagged file changed", "original issue no longer reported; no new security issues; quality gate OK", "sonarcloud.io/dashboard", COMMIT, "NightWatch never merges"]) {
    assert.ok(p.body.includes(s), `body should contain ${s}`);
  }
  const leaky = buildProposal({ run_id: RUN, finding: FINDING, handoff: { ...HANDOFF, results: [rec({ agent: "fixer(tirion)", reason: `used ${GH_TOKEN}` })] }, decision: DECISION }, liveCfg("p"), { GITHUB_TOKEN: GH_TOKEN });
  assert.ok(!leaky.body.includes(GH_TOKEN));
});

test("without a GitHub token the PR is written locally as a proposal and nothing reaches GitHub", async () => {
  const h = harness();
  const out = await run(h, localCfg(h.proposalsDir));
  assert.equal(out.delivery, "proposed");
  assert.equal(h.http.calls.length, 0);
  assert.equal(h.pushes.length, 0);
  assert.ok(out.proposal_path && existsSync(out.proposal_path));
  const md = readFileSync(out.proposal_path!, "utf8");
  assert.match(md, /gh pr create --draft --base main --head fix\/e2e-greet-s2076/);
  assert.match(md, /## NightWatch AI security fix/);
  const json = JSON.parse(readFileSync(out.proposal_path!.replace(/\.md$/, ".json"), "utf8")) as { head: string; url: null };
  assert.equal(json.head, BRANCH);
  assert.equal(out.state.status, "pr_opened");
  assert.equal(out.state.pr_url, null);
  assert.equal(out.result.agent, "pr");
  assert.equal(out.result.step, PR_STEP);
  assert.match(out.result.reason, /no GITHUB_TOKEN/);
  assert.equal(logLines(h)[0]!.action, "pr proposed");
});

test("with a token it pushes only fix/<id>, opens a DRAFT PR on the scanned repo and labels it", async () => {
  const h = harness();
  const out = await run(h, liveCfg(h.proposalsDir));
  assert.equal(out.delivery, "opened");
  assert.equal(h.pushes.length, 1);
  assert.equal(h.pushes[0]!.remote, "https://github.com/ujj14kal/nightwatch-target.git");
  assert.equal(h.pushes[0]!.branch, BRANCH);
  assert.equal(h.pushes[0]!.env.GITHUB_TOKEN, undefined, "token travels as an auth header, not a variable git could print");
  assert.equal(h.pushes[0]!.env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");

  const lookup = h.http.calls.find((c) => c.method === "GET")!;
  assert.equal(lookup.url.searchParams.get("head"), `ujj14kal:${BRANCH}`);
  assert.equal(lookup.url.searchParams.get("state"), "open");
  const create = h.http.calls.find((c) => c.method === "POST" && c.url.pathname.endsWith("/pulls"))!;
  assert.equal(create.headers.authorization, `Bearer ${GH_TOKEN}`);
  const body = create.body as Record<string, unknown>;
  assert.equal(body.draft, true);
  assert.equal(body.head, BRANCH);
  assert.equal(body.base, "main");
  assert.deepEqual((h.http.callsTo(/\/labels$/)[0]!.body as { labels: string[] }).labels, ["nightwatch", "security", "severity:blocker"]);
  assert.equal(h.http.calls.some((c) => /merge/.test(c.url.pathname)), false, "never merges");

  assert.equal(out.state.status, "pr_opened");
  assert.equal(out.state.pr_url, "https://github.com/ujj14kal/nightwatch-target/pull/12");
  assert.equal(readFindingState(h.stateDir, FINDING.key)?.pr_url, "https://github.com/ujj14kal/nightwatch-target/pull/12");
  assert.equal(out.state.attempts, 1, "attempts untouched");
  assert.equal(logLines(h)[0]!.action, "pr opened");
  assert.ok(!readFileSync(join(h.runsDir, `${RUN}.jsonl`), "utf8").includes(GH_TOKEN));
});

test("an open PR for the same head is reused, never duplicated", async () => {
  const h = harness({ existing: [{ number: 5, html_url: "https://github.com/ujj14kal/nightwatch-target/pull/5" }] });
  const out = await run(h, liveCfg(h.proposalsDir));
  assert.equal(out.state.pr_url, "https://github.com/ujj14kal/nightwatch-target/pull/5");
  assert.equal(h.http.calls.filter((c) => c.method === "POST").length, 0);
  assert.match(out.result.reason, /reused open PR #5/);
});

test("a rerun after delivery reuses the saved PR: no push, no API call, no second log line", async () => {
  const h = harness();
  await run(h, liveCfg(h.proposalsDir));
  const calls = h.http.calls.length;
  const again = await run(h, liveCfg(h.proposalsDir));
  assert.equal(again.resumed, true);
  assert.equal(h.http.calls.length, calls);
  assert.equal(h.pushes.length, 1);
  assert.equal(logLines(h).length, 1);
  assert.equal(again.state.pr_url, "https://github.com/ujj14kal/nightwatch-target/pull/12");
});

test("a crash after the PR was saved but before the state was written finishes on rerun", async () => {
  const h = harness();
  await run(h, liveCfg(h.proposalsDir));
  const p = prRecordPath(h.stateDir, FINDING.key);
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), applied: false }));
  writeJsonAtomic(statePath(h.stateDir, FINDING.key), { ...readFindingState(h.stateDir, FINDING.key)!, status: "auditing", pr_url: null });
  const again = await run(h, liveCfg(h.proposalsDir));
  assert.equal(again.state.status, "pr_opened");
  assert.equal(h.pushes.length, 1);
  assert.equal(JSON.parse(readFileSync(p, "utf8")).applied, true);
});

test("a refused push blocks: needs_human, branch kept, attempts untouched, token not logged", async () => {
  const h = harness({ pushError: `git push failed: denied for ${GH_TOKEN}` });
  const out = await run(h, liveCfg(h.proposalsDir));
  assert.equal(out.delivery, "blocked");
  assert.equal(out.state.status, "needs_human");
  assert.equal(out.state.branch, BRANCH);
  assert.equal(out.state.attempts, 1);
  assert.equal(h.http.calls.length, 0);
  assert.ok(!readFileSync(join(h.runsDir, `${RUN}.jsonl`), "utf8").includes(GH_TOKEN));
  assert.equal(existsSync(prRecordPath(h.stateDir, FINDING.key)), false, "a blocked delivery is retried next time");
});

test("a GitHub API error blocks; a label failure does not", async () => {
  const bad = harness({ createStatus: 422 });
  const out = await run(bad, liveCfg(bad.proposalsDir));
  assert.equal(out.delivery, "blocked");
  assert.match(out.result.reason, /HTTP 422/);

  const labels = harness({ labelStatus: 403 });
  const ok = await run(labels, liveCfg(labels.proposalsDir));
  assert.equal(ok.delivery, "opened");
  assert.match(ok.result.reason, /labels not added/);
});

test("a branch that moved after the audit is not pushed", async () => {
  const h = harness({ tip: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  const out = await run(h, liveCfg(h.proposalsDir));
  assert.equal(out.delivery, "blocked");
  assert.match(out.result.reason, /moved to aaaaaaaaaaaa/);
  assert.equal(h.pushes.length, 0);
});

test("anything but an audited pass for this finding is refused", async () => {
  const h = harness();
  for (const d of [{ ...DECISION, verdict: "reject" as const }, { ...DECISION, verdict: "blocked" as const }, { ...DECISION, finding_id: "other" }, { ...DECISION, branch: "main" }, { ...DECISION, commit: null }]) {
    await assert.rejects(run(h, liveCfg(h.proposalsDir), d), PrError);
  }
  assert.equal(h.pushes.length, 0);
});

test("pushEnv adds the auth header for http remotes only and drops both tokens", () => {
  const env = pushEnv({ PATH: "/bin", SONAR_TOKEN: "s", GITHUB_TOKEN: "g" }, "tok", "https://github.com/o/r.git");
  assert.equal(env.SONAR_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_CONFIG_COUNT, "1");
  assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from("x-access-token:tok").toString("base64")}`);
  assert.equal(pushEnv({ GIT_CONFIG_COUNT: "2" }, "tok", "https://github.com/o/r.git").GIT_CONFIG_KEY_2, "http.https://github.com/.extraheader");
  assert.equal(pushEnv({}, "tok", "/local/bare.git").GIT_CONFIG_COUNT, undefined);
  assert.equal(webBase("https://api.github.com"), "https://github.com");
  assert.equal(webBase("https://ghe.example.com/api/v3"), "https://ghe.example.com");
  assert.equal(defaultRemote(liveCfg("p").github), "https://github.com/ujj14kal/nightwatch-target.git");
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

test("defaultPush pushes one fix branch to a real remote and refuses any other branch", () => {
  const root = tmp("nw-pr-git-");
  const repo = join(root, "repo");
  const bare = join(root, "remote.git");
  mkdirSync(repo);
  git(root, "init", "-q", "--bare", bare);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "branch", "fix/F1");

  defaultPush(repo, bare, "fix/F1", { ...process.env });
  assert.equal(git(bare, "rev-parse", "refs/heads/fix/F1"), git(repo, "rev-parse", "fix/F1"));
  assert.equal(git(bare, "branch", "--list", "main"), "", "main was not pushed");
  assert.throws(() => defaultPush(repo, bare, "main", { ...process.env }), /git push refused/);
});
