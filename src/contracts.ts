/**
 * Shared handoff contracts for the crew (E1).
 *
 * A FindingRecord goes into every agent and a ResultRecord comes out of it.
 * FindingState is the per-finding progress record that is saved after every change.
 * Owners: Hunter (T1) produces FindingRecords; Validator/Fixer/Sandbox (Ujjwal) and
 * Auditor/PR/Reporter (Avichal) consume them and emit ResultRecords.
 */

export const FINDING_TYPES = ["VULNERABILITY", "SECURITY_HOTSPOT"] as const;
export type FindingType = (typeof FINDING_TYPES)[number];

/** Issue severities, worst first. Hotspots map their probability onto this scale. */
export const SEVERITIES = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const FINDING_STATUSES = [
  "queued",
  "validating",
  "fixing",
  "testing",
  "auditing",
  "pr_opened",
  "discarded",
  "needs_human",
  "skipped",
] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

/** A finding in one of these is never touched again in the same run. */
export const TERMINAL_STATUSES: readonly FindingStatus[] = ["pr_opened", "needs_human", "skipped"];
/** A finding in one of these was mid-step when the process stopped; that step reruns on a clean branch. */
export const IN_FLIGHT_STATUSES: readonly FindingStatus[] = ["validating", "fixing", "testing", "auditing"];

export const AGENTS = [
  "hunter",
  "validator",
  "fixer(tirion)",
  "sandbox",
  "auditor(sonarqube)",
  "pr",
  "reporter",
  "system",
] as const;
export type AgentName = (typeof AGENTS)[number];

export const VERDICTS = ["confirmed", "low_risk_skip", "needs_human"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const OUTCOMES = ["ok", "fail", "skip", "needs_human"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Failed attempts on one finding before it goes to a human. */
export const MAX_ATTEMPTS = 2;

export interface LineRange {
  start: number;
  end: number;
}

export interface FindingRecord {
  key: string;
  rule: string;
  type: FindingType;
  severity: Severity;
  file: string;
  line_range: LineRange;
  message: string;
  cwe?: string[];
  security_category?: string;
  /** Sonar effort in minutes, when known; smaller is easier. */
  effort_min?: number;
}

export interface ResultRecord {
  ts: string;
  run_id: string;
  finding_id: string;
  agent: AgentName;
  /** "k of n", e.g. "2 of 6". */
  step: string;
  outcome: Outcome;
  /** Status the finding moves to after this result. */
  next_status: FindingStatus;
  reason: string;
  verdict?: Verdict;
  evidence?: string[];
  tokens_in: number;
  tokens_out: number;
  cost: number;
  duration_ms: number;
}

export interface FindingState {
  run_id: string;
  finding_id: string;
  status: FindingStatus;
  branch: string | null;
  pr_url: string | null;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  restarts: number;
}

export class ContractError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "ContractError";
    this.field = field;
  }
}

type Obj = Record<string, unknown>;

function asObject(value: unknown, field: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ContractError(field, "must be an object");
  }
  return value as Obj;
}

function str(o: Obj, field: string): string {
  const v = o[field];
  if (typeof v !== "string" || v.trim() === "") throw new ContractError(field, "must be a non-empty string");
  return v;
}

function optStr(o: Obj, field: string): string | undefined {
  if (o[field] === undefined) return undefined;
  return str(o, field);
}

function nonNegNumber(o: Obj, field: string): number {
  const v = o[field];
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new ContractError(field, "must be a finite number >= 0");
  }
  return v;
}

function oneOf<T extends string>(o: Obj, field: string, allowed: readonly T[]): T {
  const v = o[field];
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
    throw new ContractError(field, `must be one of ${allowed.join(", ")}`);
  }
  return v as T;
}

function isoTs(o: Obj, field: string): string {
  const v = str(o, field);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) || Number.isNaN(Date.parse(v))) {
    throw new ContractError(field, "must be an ISO 8601 UTC timestamp");
  }
  return v;
}

function stringList(o: Obj, field: string): string[] | undefined {
  const v = o[field];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new ContractError(field, "must be an array of strings");
  }
  return [...(v as string[])];
}

/** A repo-relative path with no traversal; the Fixer is only allowed to touch this file. */
function repoPath(o: Obj, field: string): string {
  const v = str(o, field);
  if (v.startsWith("/") || v.split(/[\\/]/).includes("..")) {
    throw new ContractError(field, "must be a repo-relative path without '..'");
  }
  return v;
}

export function parseFindingRecord(value: unknown): FindingRecord {
  const o = asObject(value, "finding");
  const lr = asObject(o.line_range, "line_range");
  const start = nonNegNumber(lr, "start");
  const end = nonNegNumber(lr, "end");
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    throw new ContractError("line_range", "must be integers with 1 <= start <= end");
  }
  const record: FindingRecord = {
    key: str(o, "key"),
    rule: str(o, "rule"),
    type: oneOf(o, "type", FINDING_TYPES),
    severity: oneOf(o, "severity", SEVERITIES),
    file: repoPath(o, "file"),
    line_range: { start, end },
    message: str(o, "message"),
  };
  const cwe = stringList(o, "cwe");
  if (cwe) record.cwe = cwe;
  const category = optStr(o, "security_category");
  if (category) record.security_category = category;
  if (o.effort_min !== undefined) record.effort_min = nonNegNumber(o, "effort_min");
  return record;
}

const STEP_RE = /^(\d+) of (\d+)$/;

export function parseResultRecord(value: unknown): ResultRecord {
  const o = asObject(value, "result");
  const step = str(o, "step");
  const m = STEP_RE.exec(step);
  if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) {
    throw new ContractError("step", "must look like 'k of n' with 1 <= k <= n");
  }
  const record: ResultRecord = {
    ts: isoTs(o, "ts"),
    run_id: str(o, "run_id"),
    finding_id: str(o, "finding_id"),
    agent: oneOf(o, "agent", AGENTS),
    step,
    outcome: oneOf(o, "outcome", OUTCOMES),
    next_status: oneOf(o, "next_status", FINDING_STATUSES),
    reason: str(o, "reason"),
    tokens_in: nonNegNumber(o, "tokens_in"),
    tokens_out: nonNegNumber(o, "tokens_out"),
    cost: nonNegNumber(o, "cost"),
    duration_ms: nonNegNumber(o, "duration_ms"),
  };
  if (o.verdict !== undefined) record.verdict = oneOf(o, "verdict", VERDICTS);
  const evidence = stringList(o, "evidence");
  if (evidence) record.evidence = evidence;
  return record;
}

export function isTerminal(status: FindingStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export function isInFlight(status: FindingStatus): boolean {
  return IN_FLIGHT_STATUSES.includes(status);
}

/** s without leading and trailing "-" and "." characters (a linear scan, no backtracking regex). */
function trimDashesAndDots(s: string): string {
  const edge = (ch: string) => ch === "-" || ch === ".";
  let start = 0;
  let end = s.length;
  while (start < end && edge(s[start])) start++;
  while (end > start && edge(s[end - 1])) end--;
  return s.slice(start, end);
}

/** Branch name for a finding: fix/<finding-id>, made safe for git refs. */
export function fixBranchName(findingId: string): string {
  const safe = trimDashesAndDots(findingId.replace(/[^A-Za-z0-9._-]+/g, "-"));
  if (safe === "") throw new ContractError("finding_id", "has no characters usable in a branch name");
  return `fix/${safe}`;
}

export function newFindingState(runId: string, findingId: string, now: Date): FindingState {
  const ts = now.toISOString();
  return {
    run_id: runId,
    finding_id: findingId,
    status: "queued",
    branch: null,
    pr_url: null,
    attempts: 0,
    last_error: null,
    created_at: ts,
    updated_at: ts,
    restarts: 0,
  };
}

/**
 * One failed attempt (tests broke, guard rail hit, audit failed, Tirion failed...).
 * The branch is discarded; the MAX_ATTEMPTS-th failure sends the finding to a human (C7).
 */
export function applyFailure(state: FindingState, reason: string, now: Date): FindingState {
  const attempts = state.attempts + 1;
  return {
    ...state,
    attempts,
    status: attempts >= MAX_ATTEMPTS ? "needs_human" : "discarded",
    branch: null,
    last_error: reason,
    updated_at: now.toISOString(),
  };
}

/** A discarded finding with attempts left is retried from "queued". */
export function isRetryable(state: FindingState): boolean {
  return state.status === "discarded" && state.attempts < MAX_ATTEMPTS;
}
