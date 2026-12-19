/**
 * GitHub PR creation: the step after a `pass` from the Auditor (src/audit/auditor.ts). It turns the evidence
 * into a pull-request proposal on the repository being scanned (never NightWatch_AI itself) and delivers it:
 *
 *   draft_pr        GITHUB_TOKEN and GITHUB_REPO set: push fix/<id> (only that branch, never forced), reuse an
 *                   open PR for that head if one exists, otherwise open a DRAFT PR, then add labels.
 *   local_proposal  no token or repo: write <proposalsDir>/<run>/<finding>.md and .json, with the commands a
 *                   human runs to open it.
 *
 * NightWatch never merges. Either way the finding ends at `pr_opened`; `pr_url` is the PR's URL, or null for a
 * local proposal. When delivery fails for reasons outside the fix (push refused, GitHub API error, branch moved
 * after the audit), the finding goes to `needs_human`, keeps its branch and uses up no attempt.
 *
 * Crash safety: the delivered PR is saved to <stateDir>/<finding>.pr.json before the state and log are updated,
 * and a rerun for the same run and commit reuses it. A rerun after a crash before that file was written looks
 * up the open PR for the head branch first, so it never opens a duplicate.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { FindingRecord, FindingState, Outcome, ResultRecord } from "../contracts.ts";
import { fixBranchName, newFindingState, parseResultRecord } from "../contracts.ts";
import { checkGitCommand } from "../guardrails.ts";
import type { RemediationHandoff } from "../remediation.ts";
import { readFindingState, statePath, writeJsonAtomic } from "../remediation.ts";
import { RunLog, redact } from "../runlog.ts";
import type { AuditConfig, GitHubConfig, PrMode } from "./config.ts";
import { prMode } from "./config.ts";
import type { FetchLike } from "./http.ts";
import { HttpError, requestJson } from "./http.ts";
import type { RunGit } from "./scanner.ts";
import { defaultRunGit, resolveExecutable } from "./scanner.ts";
import type { AuditDecision, PrProposal } from "./types.ts";
import { AUDIT_AGENTS } from "./types.ts";

/** The PR step's place in the audit stage: auditor, then PR. */
export const PR_STEP = "2 of 2";
/** GitHub's limit on PR titles. */
const MAX_TITLE = 256;

export interface PrInput {
  run_id: string;
  finding: FindingRecord;
  /** The Remediation handoff the Auditor passed; its results feed the PR body. */
  handoff: RemediationHandoff;
  /** Must be the Auditor's `pass` for this finding. */
  decision: AuditDecision;
}

export interface PrDeps {
  fetch: FetchLike;
  /** Pushes refs/heads/<branch> to `remote`; `env` carries the auth header. */
  push(repoDir: string, remote: string, branch: string, env: NodeJS.ProcessEnv): void;
  git: RunGit;
  now(): Date;
}

export interface PrOptions {
  /** Same folder the Remediation workflow uses for <finding>.state.json. */
  stateDir: string;
  /** Run-log folder; default "runs". */
  runsDir?: string;
  /** Clone of the scanned repository that holds the fix branch. */
  repoDir: string;
  config: AuditConfig;
  /** Push destination; default https://<github host>/<owner>/<repo>.git from the config. */
  remote?: string;
  deps?: Partial<PrDeps>;
  /** Base environment for git and for log redaction; default process.env. */
  env?: NodeJS.ProcessEnv;
}

export type PrDelivery = "opened" | "proposed" | "blocked";

export interface PrOutcome {
  delivery: PrDelivery;
  proposal: PrProposal;
  /** Where the local proposal was written; null for a GitHub PR or a blocked delivery. */
  proposal_path: string | null;
  result: ResultRecord;
  state: FindingState;
  resumed: boolean;
}

/** What is saved once the PR exists, so a restart never delivers it twice. */
export interface PrRecord {
  run_id: string;
  finding_id: string;
  commit: string;
  mode: PrMode;
  finding: FindingRecord;
  decision: AuditDecision;
  proposal: PrProposal;
  proposal_path: string | null;
  pr_number: number | null;
  result: ResultRecord;
  /** True once the state and log effects are done. */
  applied: boolean;
}

export class PrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrError";
  }
}

export function prRecordPath(stateDir: string, findingId: string): string {
  return statePath(stateDir, findingId).replace(/\.state\.json$/, ".pr.json");
}

export function readPrRecord(path: string): PrRecord | null {
  if (!existsSync(path)) return null;
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as PrRecord;
    return v && typeof v === "object" && v.proposal && v.result ? v : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The proposal.

const cell = (s: string): string => s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();

function lastReason(results: ResultRecord[], agent: string): string | null {
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i];
    if (r?.agent === agent) return r.reason;
  }
  return null;
}

export function prTitle(f: FindingRecord): string {
  const t = `[NightWatch] Fix ${f.severity.toLowerCase()} ${f.rule} in ${f.file}`;
  return t.length > MAX_TITLE ? `${t.slice(0, MAX_TITLE - 3)}...` : t;
}

export function prLabels(f: FindingRecord): string[] {
  return ["nightwatch", "security", `severity:${f.severity.toLowerCase()}`];
}

/** The PR body: what was found, how it was checked and what SonarQube says now. Secrets are redacted. */
export function prBody(input: PrInput, env: NodeJS.ProcessEnv = process.env): string {
  const { finding: f, handoff: h, decision: d } = input;
  const lines = f.line_range.start === f.line_range.end ? `line ${f.line_range.start}` : `lines ${f.line_range.start}-${f.line_range.end}`;
  const s = d.sonar;
  const sonarRow = s
    ? [
        s.original_still_present ? "original issue STILL reported" : "original issue no longer reported",
        s.new_security_issues.length === 0 ? "no new security issues" : `${s.new_security_issues.length} new security issue(s)`,
        `quality gate ${s.quality_gate}`,
      ].join("; ")
    : "not available";
  const guard = h.guard ? (h.guard.ok && h.guard.violations.length === 0 ? "passed (only the flagged file changed)" : h.guard.violations.join("; ")) : "not available";
  const rows: Array<[string, string]> = [
    ["Validator (static reachability)", lastReason(h.results, "validator") ?? "not recorded"],
    ["Fix (Tirion)", lastReason(h.results, "fixer(tirion)") ?? "not recorded"],
    ["Regression tests (BASE vs BRANCH, Docker)", h.regression?.summary ?? d.regression_summary ?? "not available"],
    ["Guard rails", guard],
    ["SonarQube re-analysis", sonarRow],
  ];
  if (s?.dashboard_url) rows.push(["SonarQube dashboard", s.dashboard_url]);

  const out = [
    "## NightWatch AI security fix (draft: needs human review)",
    "",
    `**Finding:** \`${f.rule}\` (${f.type}, ${f.severity}) in \`${f.file}\`, ${lines}`,
    ...(f.cwe && f.cwe.length > 0 ? [`**CWE:** ${f.cwe.map((c) => `CWE-${c.replace(/^CWE-/i, "")}`).join(", ")}`] : []),
    "",
    `> ${cell(f.message)}`,
    "",
    "### Evidence",
    "",
    "| Check | Result |",
    "|---|---|",
    ...rows.map(([k, v]) => `| ${k} | ${cell(v)} |`),
    "",
    `Commit \`${d.commit ?? "unknown"}\` on \`${d.branch ?? "unknown"}\` · finding \`${f.key}\` · run \`${input.run_id}\``,
    "",
    "NightWatch never merges. Review the change, run the tests and merge by hand if it is right.",
    "",
  ].join("\n");
  return redact(out, env);
}

export function buildProposal(input: PrInput, cfg: AuditConfig, env: NodeJS.ProcessEnv = process.env): PrProposal {
  const repo = cfg.github.repo ? `${cfg.github.repo.owner}/${cfg.github.repo.name}` : null;
  return {
    finding_id: input.finding.key,
    repo,
    head: input.decision.branch ?? fixBranchName(input.finding.key),
    base: cfg.github.baseBranch,
    title: prTitle(input.finding),
    body: prBody(input, env),
    labels: prLabels(input.finding),
    draft: true,
    url: null,
  };
}

/** Markdown for a local proposal: the PR itself plus the commands a human runs to open it. */
export function proposalMarkdown(p: PrProposal, bodyFile: string): string {
  return [
    `# PR proposal: ${p.title}`,
    "",
    `- Head: \`${p.head}\``,
    `- Base: \`${p.base}\``,
    `- Repository: ${p.repo ?? "the scanned repository (set GITHUB_REPO to open it automatically)"}`,
    `- Labels: ${p.labels.join(", ")}`,
    "",
    "To open it as a draft PR from the scanned repository's clone:",
    "",
    "```sh",
    `git push origin ${p.head}`,
    `gh pr create --draft --base ${p.base} --head ${p.head} --title "${p.title.replace(/"/g, "'")}" --body-file "${bodyFile}"`,
    "```",
    "",
    "---",
    "",
    p.body,
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// GitHub.

/** Web origin for pushes: api.github.com -> https://github.com; GitHub Enterprise keeps its own host. */
export function webBase(apiUrl: string): string {
  const u = new URL(apiUrl);
  return u.hostname.toLowerCase() === "api.github.com" ? "https://github.com" : u.origin;
}

export function defaultRemote(gh: GitHubConfig): string {
  if (!gh.repo) throw new PrError("GITHUB_REPO is not set");
  return `${webBase(gh.apiUrl)}/${gh.repo.owner}/${gh.repo.name}.git`;
}

/**
 * Environment for `git push`: the token goes in as an HTTP auth header through GIT_CONFIG_* variables, so it
 * never appears on the command line or in the remote URL. SONAR_TOKEN is removed; prompts are disabled.
 */
export function pushEnv(base: NodeJS.ProcessEnv, token: string | null, remote: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: "0" };
  delete env.SONAR_TOKEN;
  delete env.GITHUB_TOKEN;
  if (token && /^https?:\/\//i.test(remote)) {
    const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
    const i = Number.isInteger(n) && n >= 0 ? n : 0;
    env[`GIT_CONFIG_KEY_${i}`] = `http.${new URL(remote).origin}/.extraheader`;
    env[`GIT_CONFIG_VALUE_${i}`] = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    env.GIT_CONFIG_COUNT = String(i + 1);
  }
  return env;
}

/** Pushes exactly one fix/<id> branch, never forced; ../guardrails.ts decides what is allowed. */
export function defaultPush(repoDir: string, remote: string, branch: string, env: NodeJS.ProcessEnv): void {
  const args = ["push", remote, `refs/heads/${branch}:refs/heads/${branch}`];
  const g = checkGitCommand(args);
  if (!g.ok) throw new PrError(`git push refused: ${g.violations.join("; ")}`);
  const git = resolveExecutable("git");
  if (!git) throw new PrError("git was not found in any absolute PATH directory");
  try {
    execFileSync(git, ["-C", repoDir, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    throw new PrError(`git push failed: ${(err.stderr || err.message || String(e)).trim().split(/\r?\n/).slice(-3).join(" | ")}`);
  }
}

const GH_HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "nightwatch-ai" };

interface GhPull {
  number: number;
  html_url: string;
}

function asPull(v: unknown): GhPull | null {
  const o = v as Partial<GhPull> | null;
  return o && typeof o.number === "number" && typeof o.html_url === "string" ? { number: o.number, html_url: o.html_url } : null;
}

async function findOpenPr(fetchFn: FetchLike, gh: GitHubConfig, head: string): Promise<GhPull | null> {
  const repo = gh.repo!;
  const list = await requestJson<unknown>(fetchFn, gh.apiUrl, `repos/${repo.owner}/${repo.name}/pulls`, {
    token: gh.token,
    headers: GH_HEADERS,
    query: { head: `${repo.owner}:${head}`, base: gh.baseBranch, state: "open", per_page: 10 },
  });
  if (!Array.isArray(list)) return null;
  for (const item of list) {
    const p = asPull(item);
    if (p) return p;
  }
  return null;
}

async function openDraftPr(fetchFn: FetchLike, gh: GitHubConfig, p: PrProposal): Promise<GhPull> {
  const repo = gh.repo!;
  const created = asPull(
    await requestJson<unknown>(fetchFn, gh.apiUrl, `repos/${repo.owner}/${repo.name}/pulls`, {
      method: "POST",
      token: gh.token,
      headers: GH_HEADERS,
      body: { title: p.title, head: p.head, base: p.base, body: p.body, draft: true, maintainer_can_modify: false },
    }),
  );
  if (!created) throw new PrError("GitHub created the PR but returned no number or URL");
  return created;
}

/** Labels are a convenience: a failure here is noted, never fatal. */
async function addLabels(fetchFn: FetchLike, gh: GitHubConfig, n: number, labels: string[]): Promise<string | null> {
  const repo = gh.repo!;
  try {
    await requestJson(fetchFn, gh.apiUrl, `repos/${repo.owner}/${repo.name}/issues/${n}/labels`, {
      method: "POST",
      token: gh.token,
      headers: GH_HEADERS,
      body: { labels },
    });
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

// ---------------------------------------------------------------------------------------------
// The step.

const defaultDeps = (): PrDeps => ({
  fetch: (url, init) => fetch(url, init),
  push: defaultPush,
  git: defaultRunGit,
  now: () => new Date(),
});

function result(input: PrInput, outcome: Outcome, next: FindingState["status"], reason: string, evidence: string[], end: Date, t0: number): ResultRecord {
  return parseResultRecord({
    ts: end.toISOString(),
    run_id: input.run_id,
    finding_id: input.finding.key,
    agent: AUDIT_AGENTS.pr,
    step: PR_STEP,
    outcome,
    next_status: next,
    reason,
    evidence,
    tokens_in: 0,
    tokens_out: 0,
    cost: 0,
    duration_ms: Math.max(0, end.getTime() - t0),
  });
}

/** Checks that the input really is an audited pass for this finding; a caller bug otherwise. */
function checkInput(input: PrInput): { branch: string; commit: string } {
  const { finding: f, decision: d } = input;
  if (d.verdict !== "pass") throw new PrError(`audit verdict for ${f.key} is '${d.verdict}', not 'pass'`);
  if (d.finding_id !== f.key) throw new PrError(`audit decision is for '${d.finding_id}', not '${f.key}'`);
  const expected = fixBranchName(f.key);
  if (d.branch !== expected) throw new PrError(`branch '${d.branch}' is not '${expected}'`);
  if (!d.commit) throw new PrError(`no audited commit for ${f.key}`);
  return { branch: d.branch, commit: d.commit };
}

/**
 * Delivers the PR for one audited finding. Throws PrError only when called without an audited pass; delivery
 * problems become a `blocked` outcome (needs_human).
 */
export async function runPr(input: PrInput, opts: PrOptions): Promise<PrOutcome> {
  const deps: PrDeps = { ...defaultDeps(), ...opts.deps };
  const env = opts.env ?? process.env;
  const { branch, commit } = checkInput(input);
  const f = input.finding;
  const log = new RunLog({ dir: opts.runsDir ?? "runs", runId: input.run_id, now: () => deps.now(), env });
  const recPath = prRecordPath(opts.stateDir, f.key);
  const current = readFindingState(opts.stateDir, f.key) ?? newFindingState(input.run_id, f.key, deps.now());

  let rec = readPrRecord(recPath);
  const resumed = rec !== null && rec.run_id === input.run_id && rec.finding_id === f.key && rec.commit === commit;
  if (!resumed || rec === null) {
    const t0 = deps.now().getTime();
    const mode = prMode(opts.config);
    const proposal = buildProposal(input, opts.config, env);
    const blocked = (why: string): PrOutcome => {
      const end = deps.now();
      const reason = `PR not delivered, branch ${branch} kept for a human: ${why}`;
      const state: FindingState = { ...current, status: "needs_human", branch, last_error: reason, updated_at: end.toISOString() };
      const r = result(input, "needs_human", "needs_human", reason, [why], end, t0);
      writeJsonAtomic(statePath(opts.stateDir, f.key), state);
      log.write({ agent: AUDIT_AGENTS.pr, finding_id: f.key, step: PR_STEP, action: "pr blocked", result: reason, duration_ms: r.duration_ms }, `pr blocked ${f.key} -> needs_human: ${why}`);
      return { delivery: "blocked", proposal, proposal_path: null, result: r, state, resumed: false };
    };

    // The branch must still be the commit the Auditor passed.
    let tip: string;
    try {
      tip = deps.git(opts.repoDir, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]).trim();
    } catch (e) {
      return blocked(`cannot read ${branch}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!tip.toLowerCase().startsWith(commit.toLowerCase()) && !commit.toLowerCase().startsWith(tip.toLowerCase())) {
      return blocked(`${branch} moved to ${tip.slice(0, 12)} after commit ${commit.slice(0, 12)} was audited`);
    }

    let delivered: PrProposal;
    let proposalPath: string | null = null;
    let prNumber: number | null = null;
    let reason: string;
    const evidence: string[] = [`head ${branch} at ${commit.slice(0, 12)}`];

    if (mode === "local_proposal") {
      const dir = join(opts.config.proposalsDir, input.run_id.replace(/[^A-Za-z0-9._-]+/g, "-"));
      const stem = basename(statePath(opts.stateDir, f.key)).replace(/\.state\.json$/, "");
      mkdirSync(dir, { recursive: true });
      const bodyFile = join(dir, `${stem}.body.md`);
      writeFileSync(bodyFile, proposal.body);
      proposalPath = join(dir, `${stem}.md`);
      writeFileSync(proposalPath, proposalMarkdown(proposal, bodyFile));
      writeJsonAtomic(join(dir, `${stem}.json`), proposal);
      delivered = proposal;
      reason = `PR proposal written to ${proposalPath} (${opts.config.github.token ? "no GITHUB_REPO" : "no GITHUB_TOKEN"}); a human opens it`;
      evidence.push(proposalPath);
    } else {
      const gh = opts.config.github;
      try {
        const remote = opts.remote ?? defaultRemote(gh);
        deps.push(opts.repoDir, remote, branch, pushEnv(env, gh.token, remote));
      } catch (e) {
        return blocked(redact(e instanceof Error ? e.message : String(e), { ...env, GITHUB_TOKEN: gh.token ?? "" }));
      }
      let pr: GhPull;
      let reused = false;
      try {
        const existing = await findOpenPr(deps.fetch, gh, branch);
        reused = existing !== null;
        pr = existing ?? (await openDraftPr(deps.fetch, gh, proposal));
      } catch (e) {
        return blocked(e instanceof HttpError || e instanceof PrError ? e.message : String(e));
      }
      const labelError = reused ? null : await addLabels(deps.fetch, gh, pr.number, proposal.labels);
      delivered = { ...proposal, url: pr.html_url };
      prNumber = pr.number;
      reason = `${reused ? "reused open" : "opened draft"} PR #${pr.number} on ${proposal.repo}: ${pr.html_url}${labelError ? `; labels not added: ${labelError}` : ""}`;
      evidence.push(pr.html_url);
    }

    const r = result(input, "ok", "pr_opened", reason, evidence, deps.now(), t0);
    rec = { run_id: input.run_id, finding_id: f.key, commit, mode, finding: f, decision: input.decision, proposal: delivered, proposal_path: proposalPath, pr_number: prNumber, result: r, applied: false };
    writeJsonAtomic(recPath, rec);
  }

  let state = current;
  if (!rec.applied) {
    state = { ...current, status: "pr_opened", branch, pr_url: rec.proposal.url, last_error: null, updated_at: deps.now().toISOString() };
    writeJsonAtomic(statePath(opts.stateDir, f.key), state);
    log.write(
      { agent: AUDIT_AGENTS.pr, finding_id: f.key, step: PR_STEP, action: rec.mode === "draft_pr" ? "pr opened" : "pr proposed", result: rec.result.reason, duration_ms: rec.result.duration_ms },
      `${rec.mode === "draft_pr" ? "pr opened" : "pr proposed"} ${f.key} -> pr_opened: ${rec.result.reason}`,
    );
    rec = { ...rec, applied: true };
    writeJsonAtomic(recPath, rec);
  }
  return {
    delivery: rec.mode === "draft_pr" ? "opened" : "proposed",
    proposal: rec.proposal,
    proposal_path: rec.proposal_path,
    result: rec.result,
    state,
    resumed,
  };
}
