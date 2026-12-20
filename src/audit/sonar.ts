/**
 * SonarQube / SonarCloud Web API client and the comparison the Auditor relies on: is the issue the fix
 * targeted gone from the fix branch, did the fix add security issues, and does the branch pass the gate.
 *
 * Endpoints used (all GET, Bearer token):
 *   api/ce/task                    analysis processing status (after the scanner uploads a report)
 *   api/issues/search              open VULNERABILITY issues, paged
 *   api/hotspots/search            security hotspots still TO_REVIEW, paged
 *   api/project_analyses/search    latest scratch analysis identity
 *   api/qualitygates/project_status quality gate of a branch or a specific analysis
 *
 * Issue keys differ between branches, so issues are matched by rule + file (+ nearest line), never by key.
 */
import type { FindingRecord, LineRange } from "../contracts.ts";
import type { SonarConfig } from "./config.ts";
import type { FetchLike, Query } from "./http.ts";
import { HttpError, requestJson } from "./http.ts";
import type { QualityGateCondition, QualityGateStatus, SonarEvidence, SonarIssue, SonarIssueType } from "./types.ts";
import { QUALITY_GATE_STATUSES, SONAR_ISSUE_TYPES } from "./types.ts";

export class SonarError extends Error {
  /** integrity: the fix branch is not the tested commit (wrong name, missing, or moved after testing). */
  readonly kind: "not_configured" | "integrity" | "scan_failed" | "task_failed" | "timeout" | "api";
  constructor(kind: SonarError["kind"], message: string) {
    super(message);
    this.name = "SonarError";
    this.kind = kind;
  }
}

/** Largest page the issues and hotspots APIs accept. */
export const PAGE_SIZE = 500;
/** Sonar refuses to page past 10,000 results. */
export const MAX_RESULTS = 10_000;
/** When the base branch never reported the finding, a branch issue this close to its lines counts as it. */
export const LINE_TOLERANCE = 10;

export type CeTaskStatus = "PENDING" | "IN_PROGRESS" | "SUCCESS" | "FAILED" | "CANCELED";

export interface CeTask {
  id: string;
  status: CeTaskStatus;
  errorMessage: string | null;
  analysisId: string | null;
}

export interface QualityGate {
  status: QualityGateStatus;
  conditions: QualityGateCondition[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const intOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

/** "<projectKey>:src/a.js" -> "src/a.js". A component without the prefix is returned unchanged. */
export function componentToFile(component: string, projectKey: string): string {
  return component.startsWith(`${projectKey}:`) ? component.slice(projectKey.length + 1) : component;
}

function issueType(v: unknown): SonarIssueType {
  return typeof v === "string" && (SONAR_ISSUE_TYPES as readonly string[]).includes(v) ? (v as SonarIssueType) : "CODE_SMELL";
}

function gateStatus(v: unknown): QualityGateStatus {
  return typeof v === "string" && (QUALITY_GATE_STATUSES as readonly string[]).includes(v) ? (v as QualityGateStatus) : "NONE";
}

export function parseIssue(raw: unknown, projectKey: string): SonarIssue {
  const o = obj(raw);
  const textRange = obj(o.textRange);
  return {
    key: String(o.key ?? ""),
    rule: String(o.rule ?? ""),
    type: issueType(o.type),
    file: componentToFile(String(o.component ?? ""), projectKey),
    line: intOrNull(o.line) ?? intOrNull(textRange.startLine),
    severity: strOrNull(o.severity),
    status: String(o.status ?? ""),
    message: String(o.message ?? ""),
  };
}

export function parseHotspot(raw: unknown, projectKey: string): SonarIssue {
  const o = obj(raw);
  const textRange = obj(o.textRange);
  return {
    key: String(o.key ?? ""),
    rule: String(o.ruleKey ?? obj(o.rule).key ?? ""),
    type: "SECURITY_HOTSPOT",
    file: componentToFile(String(o.component ?? ""), projectKey),
    line: intOrNull(o.line) ?? intOrNull(textRange.startLine),
    severity: strOrNull(o.vulnerabilityProbability),
    status: String(o.status ?? ""),
    message: String(o.message ?? ""),
  };
}

export class SonarClient {
  readonly #cfg: SonarConfig;
  readonly #fetch: FetchLike;
  readonly #projectKey: string;

  constructor(cfg: SonarConfig, fetchFn: FetchLike = fetch) {
    if (!cfg.token) throw new SonarError("not_configured", "SONAR_TOKEN is not set");
    if (!cfg.projectKey) throw new SonarError("not_configured", "SONAR_PROJECT_KEY is not set");
    this.#cfg = cfg;
    this.#fetch = fetchFn;
    this.#projectKey = cfg.projectKey;
  }

  get projectKey(): string {
    return this.#projectKey;
  }

  async #get(path: string, query: Query): Promise<Obj> {
    try {
      return obj(await requestJson(this.#fetch, this.#cfg.hostUrl, path, { token: this.#cfg.token, query }));
    } catch (e) {
      if (e instanceof HttpError) throw new SonarError("api", e.message);
      throw e;
    }
  }

  async task(id: string): Promise<CeTask> {
    const t = obj((await this.#get("api/ce/task", { id })).task);
    if (t.id !== id || (t.componentKey !== undefined && t.componentKey !== this.#projectKey)) {
      throw new SonarError("task_failed", `api/ce/task did not return task ${id} for ${this.#projectKey}`);
    }
    const status = t.status;
    if (status !== "PENDING" && status !== "IN_PROGRESS" && status !== "SUCCESS" && status !== "FAILED" && status !== "CANCELED") {
      throw new SonarError("api", `api/ce/task returned no known status for task ${id}`);
    }
    return { id, status, errorMessage: strOrNull(t.errorMessage), analysisId: strOrNull(t.analysisId) };
  }

  async #paged(path: string, query: Query, listField: string): Promise<unknown[]> {
    const out: unknown[] = [];
    for (let p = 1; p * PAGE_SIZE <= MAX_RESULTS; p++) {
      const body = await this.#get(path, { ...query, ps: PAGE_SIZE, p });
      const items = Array.isArray(body[listField]) ? (body[listField] as unknown[]) : [];
      out.push(...items);
      const total = typeof obj(body.paging).total === "number" ? (obj(body.paging).total as number) : (body.total as number | undefined);
      if (items.length < PAGE_SIZE || typeof total !== "number" || out.length >= total) break;
    }
    return out;
  }

  /** Open vulnerabilities; `branch` null means the project's main branch. */
  async vulnerabilities(branch: string | null): Promise<SonarIssue[]> {
    const raw = await this.#paged(
      "api/issues/search",
      {
        componentKeys: this.#projectKey,
        organization: this.#cfg.organization,
        branch,
        types: "VULNERABILITY",
        resolved: "false",
      },
      "issues",
    );
    return raw.map((r) => parseIssue(r, this.#projectKey));
  }

  /** Hotspots still waiting for review; `branch` null means the project's main branch. */
  async hotspots(branch: string | null): Promise<SonarIssue[]> {
    const raw = await this.#paged("api/hotspots/search", { projectKey: this.#projectKey, branch, status: "TO_REVIEW" }, "hotspots");
    return raw.map((r) => parseHotspot(r, this.#projectKey));
  }

  /** Vulnerabilities and open hotspots together. */
  async securityIssues(branch: string | null): Promise<SonarIssue[]> {
    const [v, h] = await Promise.all([this.vulnerabilities(branch), this.hotspots(branch)]);
    return [...v, ...h];
  }

  /** Issue and hotspot searches are not addressable by analysis ID. Check main on both sides of the read. */
  async assertLatestAnalysis(analysisId: string, commit: string): Promise<void> {
    const { analyses } = await this.#get("api/project_analyses/search", { project: this.#projectKey, ps: 1 });
    const latest = obj(Array.isArray(analyses) ? analyses[0] : null);
    if (latest.key !== analysisId || (latest.revision !== undefined && latest.revision !== commit)) {
      // Untrusted external evidence blocks the audit; it does not prove the tested fix is bad.
      throw new SonarError("task_failed", `cannot confirm latest analysis ${analysisId} for ${this.#projectKey} at ${commit}`);
    }
  }

  /** An analysis ID pins the gate to one result; otherwise read the requested branch (null for main). */
  async qualityGate(branch: string | null, analysisId?: string): Promise<QualityGate> {
    const query = analysisId ? { analysisId } : { projectKey: this.#projectKey, branch };
    const ps = obj((await this.#get("api/qualitygates/project_status", query)).projectStatus);
    const conditions = (Array.isArray(ps.conditions) ? ps.conditions : []).map((c): QualityGateCondition => {
      const o = obj(c);
      return {
        metric: String(o.metricKey ?? ""),
        status: gateStatus(o.status),
        actual: strOrNull(o.actualValue),
        threshold: strOrNull(o.errorThreshold),
      };
    });
    return { status: gateStatus(ps.status), conditions };
  }

  dashboardUrl(branch: string | null): string {
    const u = new URL(`${this.#cfg.hostUrl}/dashboard`);
    u.searchParams.set("id", this.#projectKey);
    if (branch !== null) u.searchParams.set("branch", branch);
    return u.toString();
  }
}

export interface WaitOptions {
  timeoutMs: number;
  /** Delay between polls; default 3 s. */
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls api/ce/task until the analysis is processed. FAILED, CANCELED or the timeout throw SonarError. */
export async function waitForTask(client: SonarClient, taskId: string, opts: WaitOptions): Promise<CeTask> {
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const interval = opts.intervalMs ?? 3_000;
  const deadline = now() + opts.timeoutMs;
  for (;;) {
    const t = await client.task(taskId);
    if (t.status === "SUCCESS") return t;
    if (t.status === "FAILED" || t.status === "CANCELED") {
      throw new SonarError("task_failed", `analysis task ${taskId} ${t.status}${t.errorMessage ? `: ${t.errorMessage}` : ""}`);
    }
    if (now() >= deadline) throw new SonarError("timeout", `analysis task ${taskId} still ${t.status} after ${opts.timeoutMs} ms`);
    await sleep(Math.max(0, Math.min(interval, deadline - now())));
  }
}

function distance(line: number | null, range: LineRange): number {
  if (line === null) return 0;
  if (line < range.start) return range.start - line;
  if (line > range.end) return line - range.end;
  return 0;
}

function nearest(issues: SonarIssue[], range: LineRange): SonarIssue {
  const [first, ...rest] = issues;
  if (!first) throw new Error("nearest() needs at least one issue");
  return rest.reduce((best, i) => (distance(i.line, range) < distance(best.line, range) ? i : best), first);
}

/**
 * The issue the fix targeted, if SonarQube still reports it on the branch; null when it is gone.
 *
 * When the base branch reports the same rule in the same file, the finding counts as fixed only if the
 * branch reports fewer of them (line numbers move when code is edited). When the base reports none (a
 * hand-built finding), a branch issue within LINE_TOLERANCE lines of the flagged range counts as it.
 */
export function matchOriginal(finding: FindingRecord, base: SonarIssue[], branch: SonarIssue[]): SonarIssue | null {
  const same = (i: SonarIssue): boolean => i.rule === finding.rule && i.file === finding.file;
  const onBranch = branch.filter(same);
  if (onBranch.length === 0) return null;
  const onBase = base.filter(same);
  if (onBase.length > 0) return onBranch.length < onBase.length ? null : nearest(onBranch, finding.line_range);
  const close = onBranch.filter((i) => distance(i.line, finding.line_range) <= LINE_TOLERANCE);
  return close.length === 0 ? null : nearest(close, finding.line_range);
}

/**
 * Security issues on the branch that the base does not have. Each base issue absorbs at most one branch
 * issue with the same rule and file, preferring the same message, then the nearest line.
 */
export function newSecurityIssues(base: SonarIssue[], branch: SonarIssue[]): SonarIssue[] {
  const pool = [...base];
  const added: SonarIssue[] = [];
  for (const b of branch) {
    const candidates = pool
      .map((p, idx) => ({ p, idx }))
      .filter(({ p }) => p.rule === b.rule && p.file === b.file && p.type === b.type);
    if (candidates.length === 0) {
      added.push(b);
      continue;
    }
    const score = (p: SonarIssue): number =>
      (p.message === b.message ? 0 : 1_000_000) + (p.line !== null && b.line !== null ? Math.abs(p.line - b.line) : 0);
    const [first, ...rest] = candidates;
    if (!first) continue;
    const best = rest.reduce((x, y) => (score(y.p) < score(x.p) ? y : x), first);
    pool.splice(best.idx, 1);
  }
  return added;
}

export interface BuildEvidenceInput {
  finding: FindingRecord;
  branch: string;
  commit: string;
  analysisTaskId: string | null;
  base: SonarIssue[];
  branchIssues: SonarIssue[];
  gate: QualityGate;
  dashboardUrl: string | null;
}

export function buildEvidence(i: BuildEvidenceInput): SonarEvidence {
  const original = matchOriginal(i.finding, i.base, i.branchIssues);
  const added = newSecurityIssues(i.base, i.branchIssues).filter((x) => x !== original);
  return {
    branch: i.branch,
    commit: i.commit,
    analysis_task_id: i.analysisTaskId,
    original_still_present: original,
    new_security_issues: added,
    quality_gate: i.gate.status,
    failed_conditions: i.gate.conditions.filter((c) => c.status === "ERROR" || c.status === "WARN"),
    dashboard_url: i.dashboardUrl,
  };
}

const where = (i: SonarIssue): string => `${i.rule} in ${i.file}${i.line !== null ? `:${i.line}` : ""}`;

/** Why the evidence fails the audit; empty when SonarQube confirms the fix. */
export function sonarFailures(e: SonarEvidence): string[] {
  const reasons: string[] = [];
  if (e.original_still_present) reasons.push(`SonarQube still reports ${where(e.original_still_present)}: ${e.original_still_present.message}`);
  for (const n of e.new_security_issues) reasons.push(`fix adds ${n.type === "SECURITY_HOTSPOT" ? "hotspot" : "vulnerability"} ${where(n)}`);
  if (e.quality_gate === "NONE") reasons.push("no quality gate result for the branch");
  else if (e.quality_gate !== "OK") {
    const conds = e.failed_conditions.map((c) => `${c.metric}=${c.actual ?? "?"} (limit ${c.threshold ?? "?"})`).join(", ");
    reasons.push(`quality gate ${e.quality_gate}${conds ? `: ${conds}` : ""}`);
  }
  return reasons;
}
