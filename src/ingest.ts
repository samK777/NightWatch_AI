/**
 * Findings ingestion: turns SonarQube / SonarCloud issue and hotspot records into the project's
 * FindingRecord (src/contracts.ts), one record at a time, and reports every record it cannot convert
 * instead of guessing. The night-shift runner feeds the result to runOmega(); this file does no I/O
 * except reading the JSON file, so a live SonarCloud fetch can later produce the same `unknown[]`.
 *
 * Accepted record shapes (all plain JSON objects):
 *  1. a FindingRecord already (has `line_range`),
 *  2. the reduced SonarIssue that src/audit/sonar.ts returns (`file`, `line`, `severity`, `status`),
 *  3. a raw SonarQube Web API issue or hotspot (`component` "<projectKey>:<path>", `textRange`, `ruleKey`,
 *     `vulnerabilityProbability`, `securityCategory`).
 *
 * Mapping rules (also in docs/night-shift.md):
 *  - type: only VULNERABILITY and SECURITY_HOTSPOT. A record without `type` is a hotspot only if it carries
 *    `vulnerabilityProbability` or `securityCategory`. Anything else (BUG, CODE_SMELL, ...) is rejected.
 *  - severity: BLOCKER, CRITICAL, MAJOR, MINOR, INFO are taken as they are. A hotspot's review priority
 *    (`vulnerabilityProbability`, or `severity` on a hotspot) maps HIGH -> CRITICAL, MEDIUM -> MAJOR, LOW -> MINOR.
 *    Nothing else is mapped: Sonar's newer impact levels, a missing or unknown severity are rejected.
 *  - status: when present it must be open (OPEN, CONFIRMED, REOPENED, TO_REVIEW); resolved, closed, reviewed
 *    or accepted records are rejected as "not open". No status means open.
 *  - lines: textRange.startLine/endLine when present, else `line` for both; a record without a line is rejected
 *    (a file-level issue cannot be fixed by line).
 *  - file: `file`, else the part of `component` after the first ":". Absolute and ".." paths are
 *    refused by parseFindingRecord; backslash, drive-letter, "./", "//" and .git paths are also refused here.
 *    A bad path is reported, never cleaned up into a different one.
 *  - key: kept when it is a safe id ([A-Za-z0-9._-], no "..", <= 200 chars). Otherwise it is rewritten to
 *    "<cleaned>-<8 hex of sha256(original)>", which is stable across restarts (crash recovery depends on that)
 *    and cannot collide with another key; the rewrite is reported.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FindingRecord } from "./contracts.ts";
import { parseFindingRecord } from "./contracts.ts";
import { UnsafePathError, isSafeId, resolveAllowedDir } from "./paths.ts";

export interface RejectedRecord {
  /** Position in the input array. */
  index: number;
  /** The record's key when it had a usable one. */
  key: string | null;
  reason: string;
}

export interface RewrittenKey {
  index: number;
  from: string;
  to: string;
}

export interface IngestResult {
  total: number;
  findings: FindingRecord[];
  rejected: RejectedRecord[];
  rewrittenKeys: RewrittenKey[];
  /** Non-fatal remarks about accepted records, e.g. an effort string that was not understood. */
  notes: { index: number; key: string; note: string }[];
}

export class IngestError extends Error {}

const OPEN_STATUSES = new Set(["OPEN", "CONFIRMED", "REOPENED", "TO_REVIEW"]);
const STANDARD_SEVERITIES = new Set(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]);
/** Hotspot review priority -> contract severity. */
export const PROBABILITY_TO_SEVERITY: Readonly<Record<string, FindingRecord["severity"]>> = {
  HIGH: "CRITICAL",
  MEDIUM: "MAJOR",
  LOW: "MINOR",
};
const MAX_KEY_BASE = 150;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

/** A key that satisfies isSafeId; the original when it already does. */
export function safeKey(original: string): string {
  const alreadySafe: boolean = isSafeId(original); // not a type guard here: the string stays a string below
  if (alreadySafe) return original;
  const base = original.replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.{2,}/g, "_").slice(0, MAX_KEY_BASE) || "key";
  return `${base}-${createHash("sha256").update(original).digest("hex").slice(0, 8)}`;
}

/**
 * parseFindingRecord only refuses a leading "/" and ".." segments. A record from a file we did not write must also
 * be a plain forward-slash path with no drive letter, NUL, empty or "." segment, and nothing inside .git; such a
 * path is reported, never cleaned up into a different one.
 */
function assertPlainRepoPath(file: string): void {
  const segments = file.split("/");
  if (file.includes("\\") || file.includes("\0") || /^[A-Za-z]:/.test(file) || segments.some((s) => s === "" || s === "." || s.toLowerCase() === ".git")) {
    throw new IngestError("file: must be a plain repo-relative path with '/' separators (no drive letter, './', '//', backslash or .git)");
  }
}

/**
 * Sonar effort strings such as "30min", "2h" or "2h1min" (the api/issues/search response example) in minutes;
 * null for anything else. Days ("3d") are left out on purpose: their length in hours is a server setting.
 * A linear scan, no regex.
 */
export function parseEffort(raw: string): number | null {
  const s = raw.trim();
  let i = 0;
  let total = 0;
  let sawHours = false;
  let sawMinutes = false;
  while (i < s.length) {
    let j = i;
    while (j < s.length && s[j] >= "0" && s[j] <= "9") j++;
    if (j === i || j - i > 6) return null;
    const n = Number(s.slice(i, j));
    if (s.startsWith("min", j) && !sawMinutes) {
      sawMinutes = true;
      total += n;
      i = j + 3;
    } else if (s[j] === "h" && !sawHours && !sawMinutes) {
      sawHours = true;
      total += n * 60;
      i = j + 1;
    } else {
      return null;
    }
  }
  return sawHours || sawMinutes ? total : null;
}

function effortMinutes(v: unknown): { minutes: number | null; note: string | null } {
  if (v === undefined || v === null) return { minutes: null, note: null };
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? { minutes: v, note: null } : { minutes: null, note: `effort ${v} ignored` };
  const minutes = typeof v === "string" ? parseEffort(v) : null;
  if (minutes !== null) return { minutes, note: null };
  return { minutes: null, note: `effort ${JSON.stringify(v)} not understood, left out` };
}

/** Converts one record, or throws IngestError with the reason it cannot be converted. */
export function convertRecord(raw: unknown): { finding: FindingRecord; keyRewrite: RewrittenKey | null; notes: string[] } {
  if (!isObj(raw)) throw new IngestError("record is not a JSON object");
  const notes: string[] = [];

  const originalKey = text(raw.key);
  if (originalKey === null) throw new IngestError("key: must be a non-empty string");
  const key = safeKey(originalKey);
  const keyRewrite = key === originalKey ? null : { index: -1, from: originalKey, to: key };

  // Shape 1: already a contract record.
  if (raw.line_range !== undefined) {
    if (typeof raw.file === "string") assertPlainRepoPath(raw.file);
    return { finding: parseFindingRecord({ ...raw, key }), keyRewrite, notes };
  }

  const status = text(raw.status);
  if (status !== null && !OPEN_STATUSES.has(status)) throw new IngestError(`status ${status} is not open`);

  const probability = text(raw.vulnerabilityProbability);
  const typeField = text(raw.type);
  let type: FindingRecord["type"];
  if (typeField !== null) {
    if (typeField !== "VULNERABILITY" && typeField !== "SECURITY_HOTSPOT") {
      throw new IngestError(`type ${typeField} is not supported (only VULNERABILITY and SECURITY_HOTSPOT)`);
    }
    type = typeField;
  } else if (probability !== null || text(raw.securityCategory) !== null) {
    type = "SECURITY_HOTSPOT";
  } else {
    throw new IngestError("type: missing, and the record does not look like a security hotspot");
  }

  let severity: FindingRecord["severity"];
  if (type === "SECURITY_HOTSPOT") {
    const level = probability ?? text(raw.severity);
    if (level === null) throw new IngestError("severity: a hotspot needs vulnerabilityProbability (HIGH, MEDIUM or LOW)");
    const mapped = PROBABILITY_TO_SEVERITY[level] ?? (STANDARD_SEVERITIES.has(level) ? (level as FindingRecord["severity"]) : undefined);
    if (!mapped) throw new IngestError(`severity: hotspot level ${level} has no mapping`);
    severity = mapped;
  } else {
    const level = text(raw.severity);
    if (level === null || !STANDARD_SEVERITIES.has(level)) {
      throw new IngestError(`severity: ${level === null ? "missing" : level} is not one of BLOCKER, CRITICAL, MAJOR, MINOR, INFO`);
    }
    severity = level as FindingRecord["severity"];
  }

  const component = text(raw.component);
  const file = text(raw.file) ?? (component !== null && component.includes(":") ? component.slice(component.indexOf(":") + 1) : null);
  if (file === null) throw new IngestError("file: missing (no file or component)");
  assertPlainRepoPath(file);

  let start: unknown = raw.line;
  let end: unknown = raw.line;
  if (isObj(raw.textRange)) {
    start = raw.textRange.startLine;
    end = raw.textRange.endLine ?? raw.textRange.startLine;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end)) throw new IngestError("line: the record has no line number");

  const rule = text(raw.rule) ?? text(raw.ruleKey);
  if (rule === null) throw new IngestError("rule: missing (no rule or ruleKey)");
  const effort = effortMinutes(raw.effort_min ?? raw.effort);
  if (effort.note) notes.push(effort.note);

  const candidate: Obj = {
    key,
    rule,
    type,
    severity,
    file,
    line_range: { start, end },
    message: raw.message,
    ...(Array.isArray(raw.cwe) ? { cwe: raw.cwe } : {}),
    ...(text(raw.securityCategory) !== null ? { security_category: raw.securityCategory } : {}),
    ...(effort.minutes !== null ? { effort_min: effort.minutes } : {}),
  };
  return { finding: parseFindingRecord(candidate), keyRewrite, notes };
}

/** Converts every record; one bad record never stops the others. */
export function ingestRecords(records: unknown): IngestResult {
  if (!Array.isArray(records)) throw new IngestError("findings input must be a JSON array");
  const out: IngestResult = { total: records.length, findings: [], rejected: [], rewrittenKeys: [], notes: [] };
  records.forEach((raw, index) => {
    try {
      const { finding, keyRewrite, notes } = convertRecord(raw);
      out.findings.push(finding);
      if (keyRewrite) out.rewrittenKeys.push({ ...keyRewrite, index });
      for (const note of notes) out.notes.push({ index, key: finding.key, note });
    } catch (err) {
      const k = isObj(raw) ? text(raw.key) : null;
      out.rejected.push({ index, key: k, reason: err instanceof Error ? err.message : String(err) });
    }
  });
  return out;
}

/**
 * Reads a JSON file that must hold an array of records. The path comes from the command line, so it must sit under
 * the working directory or the OS temp folder (src/paths.ts resolveAllowedDir) before anything is read.
 */
export function readFindingsFile(path: string): unknown[] {
  let safePath: string;
  try {
    safePath = resolveAllowedDir(path);
  } catch (err) {
    throw new IngestError(`findings file refused: ${err instanceof UnsafePathError ? err.message : String(err)}`);
  }
  let content: string;
  try {
    content = readFileSync(safePath, "utf8");
  } catch (err) {
    throw new IngestError(`cannot read findings file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new IngestError(`findings file ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed)) throw new IngestError(`findings file ${path} must contain a JSON array`);
  return parsed;
}
