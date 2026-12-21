/**
 * Morning Security Report: one read-only summary of a night run, built only from what the run recorded:
 *
 *   <stateDir>/<finding>.state.json   FindingState (written by Remediation, the Auditor and the PR step)
 *   <stateDir>/<finding>.audit.json   the Auditor's decision with its SonarQube evidence
 *   <stateDir>/<finding>.pr.json      the delivered PR or local proposal
 *   <runsDir>/<run_id>.jsonl          the run log (tokens, cost, time, resumes)
 *
 * It calls no model, no SonarQube and no GitHub, so it cannot claim anything the records do not show.
 * Findings that did not reach a terminal status are listed as unfinished, never as fixed.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { FindingState, FindingStatus } from "../contracts.ts";
import { FINDING_STATUSES } from "../contracts.ts";
import { writeJsonAtomic } from "../remediation.ts";
import type { RunLogEntry } from "../runlog.ts";
import { redact } from "../runlog.ts";
import type { PrRecord } from "./pr.ts";
import type { AuditDecision } from "./types.ts";

export interface FindingReport {
  finding_id: string;
  status: FindingStatus;
  attempts: number;
  restarts: number;
  branch: string | null;
  last_error: string | null;
  /** From the PR record, when there is one. */
  rule: string | null;
  file: string | null;
  severity: string | null;
  title: string | null;
  pr_url: string | null;
  proposal_path: string | null;
  audit: AuditDecision | null;
}

export interface AgentTotals {
  actions: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  duration_ms: number;
}

export interface MorningReport {
  run_id: string;
  generated_at: string;
  started_at: string | null;
  ended_at: string | null;
  counts: Record<FindingStatus, number> & { total: number; unfinished: number };
  findings: FindingReport[];
  agents: Record<string, AgentTotals>;
  resumes: number;
  /** Runner restarts by the supervisor (src/supervisor.ts): its "system" / "restart" run-log lines. */
  process_restarts: number;
  /** Lines of the run log that could not be parsed (a torn last line after a crash, for example). */
  unreadable_log_lines: number;
}

const TERMINAL: readonly FindingStatus[] = ["pr_opened", "needs_human", "skipped"];

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function isState(v: unknown): v is FindingState {
  const o = v as Partial<FindingState> | null;
  return !!o && typeof o.finding_id === "string" && typeof o.run_id === "string" && (FINDING_STATUSES as readonly string[]).includes(o.status as string);
}

export function readRunLog(runsDir: string, runId: string): { entries: RunLogEntry[]; unreadable: number } {
  const safe = runId.replace(/[^A-Za-z0-9._-]+/g, "-");
  const path = join(runsDir, `${safe}.jsonl`);
  if (!existsSync(path)) return { entries: [], unreadable: 0 };
  const entries: RunLogEntry[] = [];
  let unreadable = 0;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      const e = JSON.parse(line) as RunLogEntry;
      if (typeof e.ts === "string" && typeof e.agent === "string") entries.push(e);
      else unreadable++;
    } catch {
      unreadable++;
    }
  }
  return { entries, unreadable };
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

export interface BuildReportOptions {
  stateDir: string;
  runsDir?: string;
  runId: string;
  now?: () => Date;
  /** Every folder the report reads or writes must be inside this one; default the current directory. */
  root?: string;
}

export class ReportPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportPathError";
  }
}

/** Absolute path of `dir`, refused unless it stays inside `root`. */
export function confineToRoot(root: string, dir: string): string {
  const base = resolve(root);
  const abs = resolve(base, dir);
  if (abs !== base && !abs.startsWith(base + sep)) throw new ReportPathError(`${dir} is outside ${base}`);
  return abs;
}

export function buildReport(opts: BuildReportOptions): MorningReport {
  const root = opts.root ?? process.cwd();
  const stateDir = confineToRoot(root, opts.stateDir);
  const runsDir = confineToRoot(root, opts.runsDir ?? "runs");
  const findings: FindingReport[] = [];
  const files = existsSync(stateDir)
    ? readdirSync(stateDir).filter((f) => f.endsWith(".state.json")).sort((a, b) => a.localeCompare(b))
    : [];
  for (const file of files) {
    const state = readJson<unknown>(join(stateDir, file));
    if (!isState(state) || state.run_id !== opts.runId) continue;
    const stem = file.slice(0, -".state.json".length);
    const auditRec = readJson<{ run_id?: string; decision?: AuditDecision }>(join(stateDir, `${stem}.audit.json`));
    const prRec = readJson<PrRecord>(join(stateDir, `${stem}.pr.json`));
    const pr = prRec && prRec.run_id === opts.runId && prRec.applied ? prRec : null;
    findings.push({
      finding_id: state.finding_id,
      status: state.status,
      attempts: num(state.attempts),
      restarts: num(state.restarts),
      branch: state.branch,
      last_error: state.last_error,
      rule: pr?.finding.rule ?? null,
      file: pr?.finding.file ?? null,
      severity: pr?.finding.severity ?? null,
      title: pr?.proposal.title ?? null,
      pr_url: state.pr_url ?? pr?.proposal.url ?? null,
      proposal_path: pr?.proposal_path ?? null,
      audit: auditRec && auditRec.run_id === opts.runId && auditRec.decision ? auditRec.decision : null,
    });
  }

  const counts = Object.fromEntries(FINDING_STATUSES.map((s) => [s, 0])) as MorningReport["counts"];
  for (const f of findings) counts[f.status]++;
  counts.total = findings.length;
  counts.unfinished = findings.filter((f) => !TERMINAL.includes(f.status)).length;

  const { entries, unreadable } = readRunLog(runsDir, opts.runId);
  const agents: Record<string, AgentTotals> = {};
  for (const e of entries) {
    const a = (agents[e.agent] ??= { actions: 0, tokens_in: 0, tokens_out: 0, cost: 0, duration_ms: 0 });
    a.actions++;
    a.tokens_in += num(e.tokens_in);
    a.tokens_out += num(e.tokens_out);
    a.cost += num(e.cost);
    a.duration_ms += num(e.duration_ms);
  }
  const times = entries.map((e) => e.ts).sort((a, b) => a.localeCompare(b));
  return {
    run_id: opts.runId,
    generated_at: (opts.now ?? (() => new Date()))().toISOString(),
    started_at: times[0] ?? null,
    ended_at: times.at(-1) ?? null,
    counts,
    findings,
    agents,
    resumes: entries.filter((e) => e.action === "resume").length,
    process_restarts: entries.filter((e) => e.agent === "system" && e.action === "restart").length,
    unreadable_log_lines: unreadable,
  };
}

const cell = (s: string | null | undefined): string => (s ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim() || "-";
const minutes = (ms: number): string => `${(ms / 60_000).toFixed(1)} min`;

function sonarLine(d: AuditDecision | null): string {
  const s = d?.sonar;
  if (!s) return "no SonarQube result";
  const orig = s.original_still_present ? "still reported" : "gone";
  return `original issue ${orig}; ${s.new_security_issues.length} new security issue(s); gate ${s.quality_gate}`;
}

/**
 * Line 1 of the report: "Closed X of Y findings. Z need you." X counts findings with a PR ready for review
 * (pr_opened), Y every finding of the run, Z the findings sent to a human (needs_human).
 */
export function reportHeadline(r: MorningReport): string {
  return `Closed ${r.counts.pr_opened} of ${r.counts.total} findings. ${r.counts.needs_human} need you.`;
}

export function renderMarkdown(r: MorningReport, env: NodeJS.ProcessEnv = process.env): string {
  const c = r.counts;
  const out: string[] = [
    reportHeadline(r),
    "",
    `# NightWatch Morning Security Report: ${r.run_id}`,
    "",
    `Generated ${r.generated_at}. Run log from ${r.started_at ?? "?"} to ${r.ended_at ?? "?"}.`,
    "Built only from the run's recorded state and log; nothing was merged.",
    "",
    "## Summary",
    "",
    "| Findings | PRs ready for review | Needs a human | Skipped | Unfinished |",
    "|---|---|---|---|---|",
    `| ${c.total} | ${c.pr_opened} | ${c.needs_human} | ${c.skipped} | ${c.unfinished} |`,
    "",
  ];
  if (c.unfinished > 0) out.push(`**${c.unfinished} finding(s) did not finish and are not fixed.** See "Unfinished".`, "");

  const section = (title: string, rows: FindingReport[], head: string, row: (f: FindingReport) => string): void => {
    out.push(`## ${title}`, "");
    if (rows.length === 0) {
      out.push("None.", "");
      return;
    }
    out.push(head, `|${head.split("|").slice(1, -1).map(() => "---").join("|")}|`, ...rows.map(row), "");
  };

  section("PRs ready for review", r.findings.filter((f) => f.status === "pr_opened"),
    "| Finding | Severity | Rule | File | PR | SonarQube |",
    (f) => `| ${cell(f.finding_id)} | ${cell(f.severity)} | ${cell(f.rule)} | ${cell(f.file)} | ${cell(f.pr_url ?? (f.proposal_path ? `proposal: ${f.proposal_path}` : null))} | ${cell(sonarLine(f.audit))} |`);

  section("Rejected fixes", r.findings.filter((f) => f.audit?.verdict === "reject"),
    "| Finding | Attempts | Now | Why the Auditor rejected it |",
    (f) => `| ${cell(f.finding_id)} | ${f.attempts} | ${f.status} | ${cell(f.audit?.reasons.join("; "))} |`);

  section("Needs a human", r.findings.filter((f) => f.status === "needs_human"),
    "| Finding | Attempts | Branch kept | Reason |",
    (f) => `| ${cell(f.finding_id)} | ${f.attempts} | ${cell(f.branch)} | ${cell(f.last_error)} |`);

  section("Skipped", r.findings.filter((f) => f.status === "skipped"),
    "| Finding | Reason |",
    (f) => `| ${cell(f.finding_id)} | ${cell(f.last_error)} |`);

  section("Unfinished", r.findings.filter((f) => !TERMINAL.includes(f.status)),
    "| Finding | Last status | Attempts | Last error |",
    (f) => `| ${cell(f.finding_id)} | ${f.status} | ${f.attempts} | ${cell(f.last_error)} |`);

  section("SonarQube re-analysis", r.findings.filter((f) => f.audit?.sonar),
    "| Finding | Branch | Result | Dashboard |",
    (f) => `| ${cell(f.finding_id)} | ${cell(f.audit?.sonar?.branch)} | ${cell(sonarLine(f.audit))} | ${cell(f.audit?.sonar?.dashboard_url)} |`);

  out.push("## Run health", "", `- Resumes after a crash or restart: ${r.resumes}`, `- Restarts recorded on findings: ${r.findings.reduce((n, f) => n + f.restarts, 0)}`, `- Process restarts survived (supervisor): ${r.process_restarts}`);
  if (r.unreadable_log_lines > 0) out.push(`- Unreadable run-log lines: ${r.unreadable_log_lines}`);
  out.push("", "| Agent | Actions | Tokens in | Tokens out | Cost | Time |", "|---|---|---|---|---|---|");
  for (const [name, a] of Object.entries(r.agents).sort(([x], [y]) => x.localeCompare(y))) {
    out.push(`| ${cell(name)} | ${a.actions} | ${a.tokens_in} | ${a.tokens_out} | ${a.cost.toFixed(4)} | ${minutes(a.duration_ms)} |`);
  }
  out.push("");
  return redact(out.join("\n"), env);
}

export interface WriteReportOptions extends BuildReportOptions {
  reportsDir: string;
  env?: NodeJS.ProcessEnv;
}

/** Builds the report and writes <reportsDir>/<run_id>.md and .json. */
export function writeReport(opts: WriteReportOptions): { report: MorningReport; markdownPath: string; jsonPath: string } {
  const report = buildReport(opts);
  const reportsDir = confineToRoot(opts.root ?? process.cwd(), opts.reportsDir);
  const safe = opts.runId.replace(/[^A-Za-z0-9._-]+/g, "-");
  mkdirSync(reportsDir, { recursive: true });
  const markdownPath = join(reportsDir, `${safe}.md`);
  const jsonPath = join(reportsDir, `${safe}.json`);
  writeFileSync(markdownPath, renderMarkdown(report, opts.env));
  writeJsonAtomic(jsonPath, JSON.parse(redact(JSON.stringify(report), opts.env ?? process.env)));
  return { report, markdownPath, jsonPath };
}
