/**
 * Run log (C2): one append-only JSON line per action in runs/<run_id>.jsonl, plus a human line in
 * runs/night-shift.log such as "03:12 system picked up again from step 4 of 6".
 *
 * STAND-IN: this is a minimal writer for the remediation workflow until T1's shared logger lands; it
 * keeps the same 11 fields per line so the swap is a drop-in.
 *
 *  - files are only ever opened with flag "a" (O_APPEND): nothing is truncated or overwritten, and
 *    each line goes out in one write, so two writers on the same file interleave whole lines;
 *  - every string is redacted before it is written: values of *_TOKEN, *_KEY and *_SECRET variables
 *    (SONAR_TOKEN and GITHUB_TOKEN included) of 8+ characters, and ghp_..., github_pat_..., sk-...
 *    and "Bearer <token>" patterns.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import type { AgentName } from "./contracts.ts";
import { resolveAllowedDir, resolveInside, safeStem } from "./paths.ts";

export interface RunLogEntry {
  /** ISO 8601 UTC. */
  ts: string;
  run_id: string;
  agent: AgentName;
  finding_id: string;
  /** "k of n". */
  step: string;
  action: string;
  result: string;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  duration_ms: number;
}

/** The 11 fields of a run-log line, in the order they are written. */
export const RUN_LOG_FIELDS = [
  "ts",
  "run_id",
  "agent",
  "finding_id",
  "step",
  "action",
  "result",
  "tokens_in",
  "tokens_out",
  "cost",
  "duration_ms",
] as const;

export const REDACTED = "[REDACTED]";
const SECRET_NAME_RE = /(_TOKEN|_KEY|_SECRET)$/;
const ALWAYS_SECRET = new Set(["SONAR_TOKEN", "GITHUB_TOKEN"]);
/** Names that match SECRET_NAME_RE but hold public identifiers (a SonarCloud project key is in every dashboard URL). */
const NEVER_SECRET = new Set(["SONAR_PROJECT_KEY", "SONAR_VERIFY_PROJECT_KEY"]);
const MIN_SECRET_LENGTH = 8;
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`],
  [/\bgithub_pat_[A-Za-z0-9_]+/g, REDACTED],
  [/\bghp_[A-Za-z0-9]+/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{6,}/g, REDACTED],
];

/** Values of the secret-looking variables in env, longest first so a value inside another is not left half-hidden. */
export function secretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < MIN_SECRET_LENGTH || NEVER_SECRET.has(name)) continue;
    if (ALWAYS_SECRET.has(name) || SECRET_NAME_RE.test(name.toUpperCase())) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** Hides secret values and token patterns in text. */
export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const value of secretValues(env)) out = out.split(value).join(REDACTED);
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}

export interface RunLogOptions {
  /** Folder for <run_id>.jsonl and night-shift.log, e.g. "runs". */
  dir: string;
  runId: string;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}

export type RunLogInput = Pick<RunLogEntry, "agent" | "finding_id" | "step" | "action" | "result"> &
  Partial<Pick<RunLogEntry, "tokens_in" | "tokens_out" | "cost" | "duration_ms">>;

function appendLine(path: string, line: string): void {
  const fd = openSync(path, "a");
  try {
    writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const num = (v: number | undefined): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

const WHITESPACE_CHAR_RE = /\s/;

/**
 * Replaces every run of whitespace that holds a line break with one space; other whitespace is kept.
 * A linear scan instead of a backtracking regex.
 */
export function oneLine(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (!WHITESPACE_CHAR_RE.test(text[i])) {
      out += text[i];
      i++;
      continue;
    }
    let j = i;
    let breaks = false;
    while (j < text.length && WHITESPACE_CHAR_RE.test(text[j])) {
      if (text[j] === "\n") breaks = true;
      j++;
    }
    out += breaks ? " " : text.slice(i, j);
    i = j;
  }
  return out;
}

/** "HH:MM" in UTC. */
export function clock(d: Date): string {
  return d.toISOString().slice(11, 16);
}

export class RunLog {
  readonly runId: string;
  readonly jsonlPath: string;
  readonly humanPath: string;
  readonly #now: () => Date;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: RunLogOptions) {
    this.runId = options.runId;
    this.#now = options.now ?? (() => new Date());
    this.#env = options.env ?? process.env;
    // The folder must be under the working directory or the temp folder, and the run id only names a
    // file inside it.
    const dir = resolveAllowedDir(options.dir);
    mkdirSync(dir, { recursive: true });
    this.jsonlPath = resolveInside(dir, `${safeStem(options.runId, "run")}.jsonl`);
    this.humanPath = resolveInside(dir, "night-shift.log");
  }

  /**
   * Appends one JSON line and one human line. `human` is the text after "HH:MM agent "; when absent it
   * is built from the action, finding and result.
   */
  write(input: RunLogInput, human?: string): RunLogEntry {
    const r = (s: string) => redact(s, this.#env);
    const now = this.#now();
    const entry: RunLogEntry = {
      ts: now.toISOString(),
      run_id: r(this.runId),
      agent: input.agent,
      finding_id: r(input.finding_id),
      step: input.step,
      action: r(input.action),
      result: r(input.result),
      tokens_in: num(input.tokens_in),
      tokens_out: num(input.tokens_out),
      cost: num(input.cost),
      duration_ms: num(input.duration_ms),
    };
    appendLine(this.jsonlPath, `${JSON.stringify(entry)}\n`);
    const text = human ?? `${input.action} ${input.finding_id} (step ${input.step}): ${input.result}`;
    appendLine(this.humanPath, `${clock(now)} ${input.agent} ${oneLine(r(text))}\n`);
    return entry;
  }
}
