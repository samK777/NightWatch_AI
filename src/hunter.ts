/**
 * Vulnerability Hunter: fetches the open security findings of one SonarQube Cloud project, live, and turns them
 * into a sorted queue of FindingRecords (through src/ingest.ts, the same conversion a findings file goes through).
 *
 * Web API calls (both documented in the SonarQube Cloud Web API v1 reference; quotes in docs/integrations.md):
 *   GET api/issues/search    componentKeys=<project> types=VULNERABILITY resolved=false ps=500 p=<n> [organization]
 *   GET api/hotspots/search  projectKey=<project> status=TO_REVIEW ps=100 p=<n>
 * Every page is fetched until `paging.total` is reached. A token, when given, goes in `Authorization: Bearer`;
 * public projects answer without one. Every call has a timeout. Network errors, timeouts, HTTP 429 and 5xx are
 * retried with exponential backoff up to a cap; after the last try the error is recorded, the rest of the
 * fetch goes on and the result is marked incomplete. Nothing here throws for an API problem.
 *
 * Queue order: severity (BLOCKER, CRITICAL, MAJOR, MINOR, INFO; hotspots mapped HIGH -> CRITICAL, MEDIUM -> MAJOR,
 * LOW -> MINOR by src/ingest.ts), then ease of fix (smaller effort first, unknown effort last), then file, line, key.
 * writeQueue saves the queue under the state folder (temp file, fsync, rename) before any fixing starts.
 */
import type { FetchLike, Query } from "./audit/http.ts";
import { DEFAULT_TIMEOUT_MS, HttpError, requestJson } from "./audit/http.ts";
import type { FindingRecord } from "./contracts.ts";
import type { IngestResult } from "./ingest.ts";
import { ingestRecords } from "./ingest.ts";
import { resolveAllowedDir, resolveInside } from "./paths.ts";
import { writeJsonAtomic } from "./remediation.ts";

export const DEFAULT_SONAR_HOST = "https://sonarcloud.io";
/** api/issues/search: "Page size. Must be greater than 0 and less or equal than 500". */
export const ISSUES_PAGE_SIZE = 500;
/** api/hotspots/search documents no maximum page size, only its default of 100, so that is what is asked for. */
export const HOTSPOTS_PAGE_SIZE = 100;
/** Our own safety stop against a server that keeps reporting more pages; not a documented API limit. */
export const MAX_PAGES = 100;
export const QUEUE_FILE = "sonar-queue.json";

export const SEVERITY_RANK: Readonly<Record<FindingRecord["severity"], number>> = {
  BLOCKER: 5,
  CRITICAL: 4,
  MAJOR: 3,
  MINOR: 2,
  INFO: 1,
};

export interface RetryPolicy {
  /** Tries after the first one; default 4. */
  retries: number;
  /** First backoff delay; doubled every try. Default 1 s. */
  baseMs: number;
  /** Longest single delay. Default 30 s. */
  capMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { retries: 4, baseMs: 1_000, capMs: 30_000 };

export interface HunterOptions {
  projectKey: string;
  /** Default https://sonarcloud.io. */
  hostUrl?: string;
  /** SONAR_TOKEN; sent as a Bearer header only when set. */
  token?: string | null;
  organization?: string | null;
  fetch?: FetchLike;
  /** Per-call timeout; default 30 s. */
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  sleep?: (ms: number) => Promise<void>;
  /** One line per retry or error; never holds the token. */
  log?: (line: string) => void;
  now?: () => Date;
}

export interface HuntResult {
  project_key: string;
  host_url: string;
  fetched_at: string;
  /** False when a call still failed after its retries; the queue then holds what did arrive. */
  complete: boolean;
  errors: string[];
  /** Records the API returned: vulnerabilities and hotspots. */
  fetched: { vulnerabilities: number; hotspots: number };
  /** Accepted findings, sorted (see sortFindings). */
  queue: FindingRecord[];
  rejected: IngestResult["rejected"];
  rewrittenKeys: IngestResult["rewrittenKeys"];
  notes: IngestResult["notes"];
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Network error or timeout (no status), HTTP 429 or any 5xx. */
export function isTransient(err: unknown): boolean {
  if (!(err instanceof HttpError)) return false;
  return err.status === null || err.status === 429 || err.status >= 500;
}

/** Delay before retry number `attempt` (0-based): base * 2^attempt, never above cap. */
export function backoffDelay(attempt: number, policy: RetryPolicy): number {
  return Math.min(policy.capMs, policy.baseMs * 2 ** attempt);
}

/** Runs fn, retrying transient errors per policy. Throws the last error when it is not transient or tries run out. */
export async function withRetry<T>(
  what: string,
  fn: () => Promise<T>,
  policy: RetryPolicy,
  sleep: (ms: number) => Promise<void>,
  log: (line: string) => void,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransient(err) || attempt >= policy.retries) throw err;
      const delay = backoffDelay(attempt, policy);
      log(`${what}: ${message(err)}; retry ${attempt + 1} of ${policy.retries} in ${delay} ms`);
      await sleep(delay);
    }
  }
}

/** Sonar project keys: letters, digits and - _ . : (checked char by char), at most 400 characters. */
export function isProjectKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length === 0 || key.length > 400) return false;
  for (const ch of key) {
    const ok = (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "-" || ch === "_" || ch === "." || ch === ":";
    if (!ok) return false;
  }
  return true;
}

/** Severity first (highest first), then ease of fix (smallest effort first, unknown last), then file, line, key. */
export function sortFindings(findings: readonly FindingRecord[]): FindingRecord[] {
  const effort = (f: FindingRecord): number => (typeof f.effort_min === "number" ? f.effort_min : Number.POSITIVE_INFINITY);
  return [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      effort(a) - effort(b) ||
      a.file.localeCompare(b.file) ||
      a.line_range.start - b.line_range.start ||
      a.key.localeCompare(b.key),
  );
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});

/** Fetches the open vulnerabilities and TO_REVIEW hotspots of one project, all pages, and builds the sorted queue. */
export async function hunt(opts: HunterOptions): Promise<HuntResult> {
  if (!isProjectKey(opts.projectKey)) throw new TypeError("project key may contain only letters, digits, '-', '_', '.' and ':'");
  let host = opts.hostUrl ?? DEFAULT_SONAR_HOST;
  while (host.endsWith("/")) host = host.slice(0, -1);
  const fetchFn = opts.fetch ?? fetch;
  const policy: RetryPolicy = { ...DEFAULT_RETRY, ...opts.retry };
  const sleep = opts.sleep ?? realSleep;
  const log = opts.log ?? (() => {});
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = opts.token ?? null;
  const errors: string[] = [];

  const paged = async (path: string, query: Query, listField: string, pageSize: number): Promise<unknown[]> => {
    const out: unknown[] = [];
    for (let p = 1; p <= MAX_PAGES; p++) {
      const what = `GET ${path} page ${p}`;
      let body: Obj;
      try {
        body = obj(await withRetry(what, () => requestJson(fetchFn, host, path, { token, query: { ...query, ps: pageSize, p }, timeoutMs }), policy, sleep, log));
      } catch (err) {
        const line = `${what} failed, continuing without it: ${message(err)}`;
        errors.push(line);
        log(line);
        break;
      }
      const items = Array.isArray(body[listField]) ? (body[listField] as unknown[]) : [];
      out.push(...items);
      const total = obj(body.paging).total;
      if (items.length === 0 || typeof total !== "number" || out.length >= total) break;
    }
    return out;
  };

  const vulnerabilities = await paged(
    "api/issues/search",
    { componentKeys: opts.projectKey, types: "VULNERABILITY", resolved: "false", organization: opts.organization ?? null },
    "issues",
    ISSUES_PAGE_SIZE,
  );
  const hotspots = await paged("api/hotspots/search", { projectKey: opts.projectKey, status: "TO_REVIEW" }, "hotspots", HOTSPOTS_PAGE_SIZE);

  const ingest = ingestRecords([...vulnerabilities, ...hotspots]);
  return {
    project_key: opts.projectKey,
    host_url: host,
    fetched_at: (opts.now ?? (() => new Date()))().toISOString(),
    complete: errors.length === 0,
    errors,
    fetched: { vulnerabilities: vulnerabilities.length, hotspots: hotspots.length },
    queue: sortFindings(ingest.findings),
    rejected: ingest.rejected,
    rewrittenKeys: ingest.rewrittenKeys,
    notes: ingest.notes,
  };
}

/** Refuses to dispatch an incomplete or wholly rejected live queue to Omega. */
export function assertUsableHunt(result: HuntResult): void {
  if (!result.complete) {
    throw new Error(`SonarCloud fetch incomplete; refusing to use a partial queue: ${result.errors.join("; ")}`);
  }
  const total = result.fetched.vulnerabilities + result.fetched.hotspots;
  if (total > 0 && result.queue.length === 0 && result.rejected.length > 0) {
    const reasons = result.rejected.map((r) => `#${r.index}${r.key ? ` (${r.key})` : ""}: ${r.reason}`).join("; ");
    throw new Error(`all ${total} fetched SonarCloud record(s) were rejected; Omega will not start: ${reasons}`);
  }
}

/** Saves the queue as <stateDir>/sonar-queue.json (temp file, fsync, rename) and returns the path. */
export function writeQueue(stateDir: string, result: HuntResult): string {
  const path = resolveInside(resolveAllowedDir(stateDir), QUEUE_FILE);
  writeJsonAtomic(path, result);
  return path;
}

/** Human summary of a fetch, one line each; keys, rules, files and lines only (no tokens ever reach a HuntResult). */
export function formatHunt(result: HuntResult): string[] {
  const out: string[] = [];
  const q = result.queue;
  out.push(`hunter: ${result.project_key} on ${result.host_url} at ${result.fetched_at}`);
  out.push(
    `fetched ${Number(result.fetched.vulnerabilities)} open vulnerabilit${result.fetched.vulnerabilities === 1 ? "y" : "ies"} and ${Number(result.fetched.hotspots)} hotspot(s) to review; ` +
      `${Number(q.length)} queued, ${Number(result.rejected.length)} rejected${result.complete ? "" : " (INCOMPLETE: a call failed after retries)"}`,
  );
  if (q.length === 0) out.push("queue empty: nothing to fix");
  q.forEach((f, i) => {
    const effort = typeof f.effort_min === "number" ? `${f.effort_min}min` : "effort ?";
    out.push(`  ${i + 1}. ${f.severity.padEnd(8)} ${f.type.padEnd(16)} ${effort.padEnd(9)} ${f.rule}  ${f.file}:${f.line_range.start}-${f.line_range.end}  ${f.key}`);
  });
  for (const r of result.rejected) out.push(`  rejected #${r.index}${r.key ? ` (${r.key})` : ""}: ${r.reason}`);
  for (const e of result.errors) out.push(`  error: ${e}`);
  return out;
}
