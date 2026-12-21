/**
 * Exploitability Validator (E2), static analysis only.
 *
 * Scope boundary: this module only reads source files. It never writes, runs or stores
 * exploits, payloads or PoC code. "Exploitability" here means static evidence that a
 * finding is real and reachable; anything it cannot decide goes to a human.
 *
 * Questions answered per finding:
 *   1. Is it in test-only, example or vendored code?      -> low_risk_skip(reason)
 *   2. Is the flagged file reachable from an entry point? -> otherwise needs_human
 *   3. Is the flagged code dead (an unreferenced, unexported function)? -> low_risk_skip(reason)
 *   Anything uncertain (missing file, unsupported language, no entry points) -> needs_human.
 *
 * The repository's main Dockerfile has no import graph: it is confirmed when the flagged line holds an
 * instruction one of the supported rules can be fixed in (src/dockerfile.ts).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import type { FindingRecord, FindingStatus, ResultRecord, Verdict } from "./contracts.ts";
import { DOCKERFILE, unsupportedDockerfile } from "./dockerfile.ts";

export interface ValidatorConfig {
  /** Repo-relative entry files, e.g. ["src/server.js"]. When empty, package.json main/bin are used. */
  entryPoints?: string[];
}

export interface ValidatorResult {
  verdict: Verdict;
  reason: string;
  evidence: string[];
}

const JS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

const TEST_DIR_RE = /(?:^|\/)(?:test|tests|__tests__|__mocks__|spec|e2e|cypress)\//i;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const EXAMPLE_RE = /(?:^|\/)(?:examples?|samples?|demos?)\//i;
const VENDOR_DIR_RE = /(?:^|\/)(?:vendor|node_modules|third_party|bower_components)\//i;
const MINIFIED_RE = /\.min\.js$/i;

export function classifyPath(file: string): ValidatorResult | null {
  if (TEST_DIR_RE.test(file) || TEST_FILE_RE.test(file)) {
    return { verdict: "low_risk_skip", reason: "test-only code", evidence: [`${file} is a test file`] };
  }
  if (EXAMPLE_RE.test(file)) {
    return { verdict: "low_risk_skip", reason: "example code", evidence: [`${file} is under an example folder`] };
  }
  if (VENDOR_DIR_RE.test(file) || MINIFIED_RE.test(file)) {
    return { verdict: "low_risk_skip", reason: "vendored code; fix it upstream", evidence: [`${file} is vendored`] };
  }
  return null;
}

/**
 * Removes comments, keeping line breaks. With blankStrings, string and template contents are
 * replaced by spaces too, so braces inside them don't count.
 */
export function stripSource(src: string, blankStrings: boolean): string {
  let out = "";
  let i = 0;
  const n = src.length;
  const keep = (ch: string) => (ch === "\n" ? "\n" : " ");
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && src[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        out += keep(src[i]);
        i++;
      }
      if (i < n) {
        out += "  ";
        i += 2;
      }
    } else if (ch === '"' || ch === "'" || ch === "`") {
      out += ch;
      i++;
      while (i < n && src[i] !== ch) {
        if (src[i] === "\\" && i + 1 < n) {
          out += blankStrings ? keep(src[i]) + keep(src[i + 1]) : src[i] + src[i + 1];
          i += 2;
          continue;
        }
        if (ch !== "`" && src[i] === "\n") break;
        out += blankStrings ? keep(src[i]) : src[i];
        i++;
      }
      if (i < n && src[i] === ch) {
        out += ch;
        i++;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

const CALL_IMPORT_RES = [/\brequire\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g, /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g];
/** `import` / `export` as a keyword followed by whitespace; the clause after it is parsed by hand. */
const STATEMENT_KEYWORD_RES = { import: /\bimport(?=\s)/g, export: /\bexport(?=\s)/g } as const;
const WS_RE = /\s/;

const isQuote = (ch: string | undefined): boolean => ch === "'" || ch === '"';

/** The specifier in a quoted string starting at `quote`: [specifier, index after the closing quote], or null. */
function quotedSpecifier(text: string, quote: number): [string, number] | null {
  let i = quote + 1;
  while (i < text.length && !isQuote(text[i]) && text[i] !== "\n") i++;
  if (i === quote + 1 || !isQuote(text[i])) return null;
  return [text.slice(quote + 1, i), i + 1];
}

/**
 * True when `clause` (the text between the keyword and the quote, holding no quote, backtick or ";") is
 * `<ws> <anything> <ws> from <ws>`: the shape of `import x from "..."` and `export {x} from "..."`.
 */
function isFromClause(clause: string): boolean {
  const body = clause.trimEnd();
  if (body.length === clause.length || !body.endsWith("from")) return false;
  const head = body.slice(0, -"from".length);
  return head.length >= 2 && WS_RE.test(head[0]) && WS_RE.test(head[head.length - 1]);
}

/**
 * Specifiers of `import "x"`, `import ... from "x"` and `export ... from "x"`, found by a linear scan
 * instead of a backtracking regex.
 */
function statementSpecifiers(text: string, keyword: "import" | "export"): string[] {
  const out: string[] = [];
  let resumeAt = 0;
  for (const m of text.matchAll(STATEMENT_KEYWORD_RES[keyword])) {
    if (m.index < resumeAt) continue;
    const from = m.index + m[0].length;
    let end = from;
    while (end < text.length && !isQuote(text[end]) && text[end] !== "`" && text[end] !== ";") end++;
    if (!isQuote(text[end])) continue;
    const clause = text.slice(from, end);
    const bare = keyword === "import" && clause.trim() === "";
    if (!bare && !isFromClause(clause)) continue;
    const spec = quotedSpecifier(text, end);
    if (!spec) continue;
    out.push(spec[0]);
    resumeAt = spec[1];
  }
  return out;
}

/** Relative module specifiers a JS/TS file imports, requires or re-exports. */
export function relativeImports(src: string): string[] {
  const text = stripSource(src, false);
  const found = new Set<string>();
  const specs = [...statementSpecifiers(text, "import"), ...statementSpecifiers(text, "export")];
  for (const re of CALL_IMPORT_RES) {
    for (const m of text.matchAll(re)) specs.push(m[1]);
  }
  for (const spec of specs) {
    if (spec.startsWith(".")) found.add(spec);
  }
  return [...found];
}

function isFile(root: string, rel: string): boolean {
  const abs = posix.join(root, rel);
  return existsSync(abs) && statSync(abs).isFile();
}

/** Resolves a relative specifier the way Node/TypeScript bundlers usually do. */
export function resolveImport(root: string, fromFile: string, spec: string): string | null {
  const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  if (base.startsWith("..")) return null;
  const candidates = [base];
  const jsExt = /\.[cm]?jsx?$/.exec(base);
  if (jsExt) {
    const stem = base.slice(0, -jsExt[0].length);
    candidates.push(...[".ts", ".tsx", ".mts", ".cts"].map((e) => stem + e));
  }
  candidates.push(...JS_EXTS.map((e) => base + e));
  candidates.push(...JS_EXTS.map((e) => posix.join(base, "index" + e)));
  return candidates.find((c) => isFile(root, c)) ?? null;
}

/** Entry points from config, else from package.json "main" and "bin". */
export function findEntryPoints(root: string, config: ValidatorConfig): string[] {
  const listed = (config.entryPoints ?? []).map((e) => posix.normalize(e));
  if (listed.length > 0) return listed.filter((e) => isFile(root, e));
  if (!isFile(root, "package.json")) return [];
  let pkg: { main?: unknown; bin?: unknown };
  try {
    pkg = JSON.parse(readFileSync(posix.join(root, "package.json"), "utf8"));
  } catch {
    return [];
  }
  const out: string[] = [];
  if (typeof pkg.main === "string") out.push(pkg.main);
  if (typeof pkg.bin === "string") out.push(pkg.bin);
  if (pkg.bin && typeof pkg.bin === "object") {
    for (const v of Object.values(pkg.bin)) if (typeof v === "string") out.push(v);
  }
  return out
    .map((e) => posix.normalize(e))
    .map((e) => (isFile(root, e) ? e : resolveImport(root, "package.json", "./" + e)))
    .filter((e): e is string => e !== null);
}

/** Breadth-first walk of the import graph: every reachable file mapped to the file that imported it. */
export function walkImports(root: string, entries: string[]): Map<string, string | null> {
  const parent = new Map<string, string | null>();
  const queue: string[] = [];
  for (const e of entries) {
    if (!parent.has(e)) {
      parent.set(e, null);
      queue.push(e);
    }
  }
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (!JS_EXTS.includes(posix.extname(file))) continue;
    for (const spec of relativeImports(readFileSync(posix.join(root, file), "utf8"))) {
      const dep = resolveImport(root, file, spec);
      if (dep && !parent.has(dep)) {
        parent.set(dep, file);
        queue.push(dep);
      }
    }
  }
  return parent;
}

/** The import chain entry -> ... -> target in a walked graph, or null if target is unreachable. */
export function importChain(graph: Map<string, string | null>, target: string): string[] | null {
  if (!graph.has(target)) return null;
  const chain = [target];
  let p = graph.get(target);
  while (p) {
    chain.unshift(p);
    p = graph.get(p);
  }
  return chain;
}

const FN_DECL = /^\s*(export\s+)?(default\s+)?(async\s+)?function\s*(?:\*\s*)?([A-Za-z_$][\w$]*)\s*\(/;
const FN_EXPR =
  /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;

export interface EnclosingFunction {
  name: string;
  exported: boolean;
  startLine: number;
  endLine: number;
}

/** Closing line of the brace block that opens at or after headerLine (1-based), or null. */
function blockEnd(lines: string[], headerLine: number): number | null {
  let depth = 0;
  let opened = false;
  for (let l = headerLine - 1; l < lines.length; l++) {
    for (const ch of lines[l]) {
      if (ch === "{") {
        depth++;
        opened = true;
      } else if (ch === "}") {
        depth--;
        if (opened && depth === 0) return l + 1;
      }
    }
  }
  return null;
}

/** The innermost named function whose body contains lines start..end (1-based). */
export function enclosingFunction(src: string, start: number, end: number): EnclosingFunction | null {
  const lines = stripSource(src, true).split("\n");
  for (let l = Math.min(start, lines.length); l >= 1; l--) {
    const line = lines[l - 1];
    const decl = FN_DECL.exec(line);
    const expr = decl ? null : FN_EXPR.exec(line);
    if (!decl && !expr) continue;
    const close = blockEnd(lines, l);
    if (close === null || close < end) continue;
    return decl
      ? { name: decl[4], exported: Boolean(decl[1]), startLine: l, endLine: close }
      : { name: (expr as RegExpExecArray)[2], exported: Boolean((expr as RegExpExecArray)[1]), startLine: l, endLine: close };
  }
  return null;
}

function countWord(text: string, word: string): number {
  const re = new RegExp(`(?<![\\w$])${word.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
  return text.match(re)?.length ?? 0;
}

export function validateFinding(root: string, finding: FindingRecord, config: ValidatorConfig = {}): ValidatorResult {
  const pathClass = classifyPath(finding.file);
  if (pathClass) return pathClass;

  if (!isFile(root, finding.file)) {
    return { verdict: "needs_human", reason: "flagged file not found on main", evidence: [finding.file] };
  }
  if (finding.file === DOCKERFILE) {
    const problem = unsupportedDockerfile(readFileSync(posix.join(root, DOCKERFILE), "utf8"), finding);
    if (problem) return { verdict: "needs_human", reason: problem, evidence: [DOCKERFILE] };
    return { verdict: "confirmed", reason: "flagged instruction is in the repository's main Dockerfile", evidence: [`${DOCKERFILE}:${finding.line_range.start}`] };
  }
  if (!JS_EXTS.includes(posix.extname(finding.file))) {
    return {
      verdict: "needs_human",
      reason: "reachability analysis supports JS/TS files only",
      evidence: [finding.file],
    };
  }
  const src = readFileSync(posix.join(root, finding.file), "utf8");
  const lineCount = src.split("\n").length;
  if (finding.line_range.end > lineCount) {
    return {
      verdict: "needs_human",
      reason: `flagged lines ${finding.line_range.start}-${finding.line_range.end} are past the end of the file (${lineCount} lines); Sonar data may be stale`,
      evidence: [finding.file],
    };
  }

  const entries = findEntryPoints(root, config);
  if (entries.length === 0) {
    return { verdict: "needs_human", reason: "no entry points configured or found in package.json", evidence: [] };
  }
  const graph = walkImports(root, entries);
  const chain = importChain(graph, finding.file);
  if (!chain) {
    return {
      verdict: "needs_human",
      reason: "not reachable through static imports from any entry point; it may be loaded dynamically",
      evidence: entries.map((e) => `entry: ${e}`),
    };
  }
  const reach = `reachable: ${chain.join(" -> ")}`;

  const fn = enclosingFunction(src, finding.line_range.start, finding.line_range.end);
  if (fn && !fn.exported) {
    let mentions = 0;
    for (const f of graph.keys()) {
      mentions += countWord(stripSource(readFileSync(posix.join(root, f), "utf8"), false), fn.name);
    }
    if (mentions <= 1) {
      return {
        verdict: "low_risk_skip",
        reason: `dead code: function ${fn.name} is never referenced`,
        evidence: [reach, `${finding.file}:${fn.startLine}-${fn.endLine} defines ${fn.name}, used nowhere else`],
      };
    }
    return {
      verdict: "confirmed",
      reason: `reachable from ${chain[0]}; function ${fn.name} is referenced`,
      evidence: [reach, `${fn.name} mentioned ${mentions - 1} time(s) besides its definition`],
    };
  }
  return { verdict: "confirmed", reason: `reachable from ${chain[0]}`, evidence: [reach] };
}

const NEXT_STATUS: Record<Verdict, FindingStatus> = {
  confirmed: "fixing",
  low_risk_skip: "skipped",
  needs_human: "needs_human",
};

/** Runs the Validator and wraps its verdict as the ResultRecord for the handoff. */
export function runValidator(
  root: string,
  finding: FindingRecord,
  ctx: { runId: string; step: string; now?: () => Date },
  config: ValidatorConfig = {},
): ResultRecord {
  const now = ctx.now ?? (() => new Date());
  const t0 = now().getTime();
  let result: ValidatorResult;
  try {
    result = validateFinding(root, finding, config);
  } catch (err) {
    result = {
      verdict: "needs_human",
      reason: `validator error: ${err instanceof Error ? err.message : String(err)}`,
      evidence: [],
    };
  }
  const end = now();
  return {
    ts: end.toISOString(),
    run_id: ctx.runId,
    finding_id: finding.key,
    agent: "validator",
    step: ctx.step,
    outcome: result.verdict === "confirmed" ? "ok" : result.verdict === "low_risk_skip" ? "skip" : "needs_human",
    next_status: NEXT_STATUS[result.verdict],
    reason: result.verdict === "low_risk_skip" ? `low_risk_skip(${result.reason})` : result.reason,
    verdict: result.verdict,
    evidence: result.evidence,
    tokens_in: 0,
    tokens_out: 0,
    cost: 0,
    duration_ms: end.getTime() - t0,
  };
}
