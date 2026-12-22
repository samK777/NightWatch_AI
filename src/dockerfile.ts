/**
 * Dockerfile findings: what the crew accepts, what it tells the Fixer, and what a fix may change.
 *
 * Building an image runs the commands in the file Tirion has just edited, with network access. So a fix is
 * compared instruction by instruction with the base Dockerfile and must match the one narrow shape its rule
 * allows BEFORE anything is built (src/remediation.ts). Everything else is rejected, including any change to
 * the base image, start command, parser directives, downloads or other commands.
 */
import { execFileSync } from "node:child_process";
import type { FindingRecord } from "./contracts.ts";
import { gitBin, safeEnv } from "./paths.ts";

/** Only the repository's main Dockerfile is supported. */
export const DOCKERFILE = "Dockerfile";

export const ROOT_USER_RULE = "docker:S6471";
export const INSTALL_SCRIPTS_RULE = "docker:S6505";
export const BROAD_COPY_RULE = "docker:S6470";

export interface Instruction {
  keyword: string;
  /** Arguments with continuations joined and whitespace collapsed. */
  args: string;
  /** 1-based, inclusive. */
  start: number;
  end: number;
}

export interface ParsedDockerfile {
  /** Leading `# syntax=`, `# escape=` and `# check=` lines, which change how the file is built. */
  directives: string[];
  instructions: Instruction[];
}

const DIRECTIVE_RE = /^#\s*(?:syntax|escape|check)\s*=/i;

/** Throws on forms it does not model (heredocs), so callers refuse the file instead of misreading it. */
export function parseDockerfile(text: string): ParsedDockerfile {
  const directives: string[] = [];
  const instructions: Instruction[] = [];
  let parts: string[] = [];
  let start = 0;
  const lines = text.split(/\r?\n/);
  const flush = (end: number): void => {
    // Like Docker, join continued lines with nothing in between: "ci\" + "--x" is one word, "ci--x".
    const joined = parts.join("").replace(/\s+/g, " ").trim();
    parts = [];
    if (joined === "") return;
    if (joined.includes("<<")) throw new Error(`line ${start}: heredocs are not supported`);
    const space = joined.indexOf(" ");
    const keyword = (space < 0 ? joined : joined.slice(0, space)).toUpperCase();
    instructions.push({ keyword, args: space < 0 ? "" : joined.slice(space + 1), start, end });
  };
  lines.forEach((raw, i) => {
    const line = raw.trim();
    // Docker drops comment and blank lines, also between the lines of a continued instruction.
    if (line === "" || line.startsWith("#")) {
      if (DIRECTIVE_RE.test(line)) directives.push(line);
      return;
    }
    if (parts.length === 0) start = i + 1;
    const continued = line.endsWith("\\");
    parts.push(continued ? raw.slice(0, raw.lastIndexOf("\\")) : raw);
    if (!continued) flush(i + 1);
  });
  if (parts.length > 0) flush(lines.length);
  return { directives, instructions };
}

const tokens = (args: string): string[] => args.split(" ").filter((t) => t !== "");
const same = (a: Instruction | undefined, b: Instruction | undefined): boolean =>
  a !== undefined && b !== undefined && a.keyword === b.keyword && a.args === b.args;
const show = (i: Instruction): string => `${i.keyword} ${i.args}`.trim();

type RuleShape = { keyword: string; matches: (args: string) => boolean };

/** The instruction each supported rule flags. JSON-array forms go to a human. */
const FLAGGED: Readonly<Record<string, RuleShape>> = {
  [ROOT_USER_RULE]: { keyword: "FROM", matches: () => true },
  [INSTALL_SCRIPTS_RULE]: { keyword: "RUN", matches: (a) => !a.startsWith("[") && /(?:^|\s)(?:npm|yarn|pnpm)\s/.test(a) },
  [BROAD_COPY_RULE]: { keyword: "COPY", matches: (a) => !a.includes("[") && !a.includes("--from") },
};

/** Index of the flagged instruction, or the reason this finding needs a human. */
function locate(parsed: ParsedDockerfile, finding: Pick<FindingRecord, "rule" | "line_range">): number | string {
  const shape = Object.hasOwn(FLAGGED, finding.rule) ? FLAGGED[finding.rule] : undefined;
  if (!shape) return `Dockerfile rule ${finding.rule} is not supported`;
  if (parsed.directives.some((d) => /^#\s*escape/i.test(d))) return "Dockerfiles with an escape directive are not supported";
  if (parsed.instructions.filter((i) => i.keyword === "FROM").length !== 1) return "only single-stage Dockerfiles are supported";
  const at = parsed.instructions.findIndex((i) => i.start <= finding.line_range.end && i.end >= finding.line_range.start);
  const hit = parsed.instructions[at];
  if (!hit || hit.keyword !== shape.keyword || !shape.matches(hit.args)) {
    return `line ${finding.line_range.start} is not a ${shape.keyword} instruction ${finding.rule} can be fixed in; Sonar data may be stale`;
  }
  return at;
}

/** Null when the crew can fix this Dockerfile finding, else why a human must. */
export function unsupportedDockerfile(text: string, finding: Pick<FindingRecord, "rule" | "line_range">): string | null {
  try {
    const at = locate(parseDockerfile(text), finding);
    return typeof at === "string" ? at : null;
  } catch (err) {
    return `Dockerfile not understood: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** user or user:group, neither of them root. */
function isNonRoot(value: string): boolean {
  const names = value.split(":");
  return names.length <= 2 && names.every((n) => /^[a-z0-9_][a-z0-9_-]*$/i.test(n) && !/^(?:root|0+)$/i.test(n));
}

/** A plain relative path: no variables, wildcards, "." or "..". */
function isPlainPath(path: string): boolean {
  const parts = path.replace(/^\.\//, "").replace(/\/$/, "").split("/");
  return parts.every((p) => /^[\w@.+-]+$/.test(p) && p !== "." && p !== "..");
}

/** The working directory in force before instruction `at`, when it is a plain absolute path other than "/". */
function workdirAt(instructions: Instruction[], at: number): string | null {
  const dir = instructions.slice(0, at).filter((i) => i.keyword === "WORKDIR").at(-1)?.args.replace(/\/$/, "");
  return dir?.startsWith("/") && isPlainPath(dir.slice(1)) ? dir : null;
}

function isInWorkdir(path: string, workdir: string | null): boolean {
  if (path === "." || path === "./") return true;
  if (!path.startsWith("/")) return isPlainPath(path);
  const p = path.replace(/\/$/, "");
  return workdir !== null && (p === workdir || (p.startsWith(`${workdir}/`) && isPlainPath(p.slice(workdir.length + 1))));
}

const SENSITIVE_RE = /(?:^|\/)(?:\.env[^/]*|\.git|\.npmrc|\.ssh|\.aws|\.docker|id_[a-z0-9]+|[^/]*\.(?:pem|key|p12|pfx))(?:\/|$)/i;

function checkInstallScripts(base: Instruction[], head: Instruction[], at: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < Math.max(base.length, head.length); i++) {
    if (same(base[i], head[i])) continue;
    const rest = head[i] ? tokens(head[i].args) : [];
    const flag = rest.indexOf("--ignore-scripts");
    if (flag >= 0) rest.splice(flag, 1);
    if (i === at && flag >= 0 && head[i].keyword === "RUN" && rest.join(" ") === base[i].args) continue;
    out.push(`only --ignore-scripts may be added to the flagged RUN: ${show(head[i] ?? base[i])}`);
  }
  return out;
}

function checkBroadCopy(base: Instruction[], head: Instruction[], at: number): string[] {
  const after = base.length - at - 1;
  const end = head.length - after;
  const kept = end > at && base.slice(0, at).every((b, i) => same(b, head[i])) && base.slice(at + 1).every((b, i) => same(b, head[end + i]));
  if (!kept) return ["only the flagged COPY may be replaced, and only with narrower COPY instructions"];
  const flagsOf = (i: Instruction): string => tokens(i.args).filter((t) => t.startsWith("--")).join(" ");
  const workdir = workdirAt(base, at);
  const out: string[] = [];
  for (const copy of head.slice(at, end)) {
    const paths = tokens(copy.args).filter((t) => !t.startsWith("--"));
    const dest = paths.pop();
    const ok = copy.keyword === "COPY" && flagsOf(copy) === flagsOf(base[at]) && dest !== undefined && paths.length > 0 &&
      isInWorkdir(dest, workdir) && paths.every((p) => isPlainPath(p) && !SENSITIVE_RE.test(p));
    if (!ok) out.push(`each replacement must be a COPY of named project paths into the working directory: ${show(copy)}`);
  }
  return out;
}

function isWorkdirChown(i: Instruction, workdir: string | null): boolean {
  const t = tokens(i.args);
  if (i.keyword !== "RUN" || t.shift() !== "chown") return false;
  if (t[0] === "-R") t.shift();
  const owner = t.shift();
  return owner !== undefined && isNonRoot(owner) && t.length > 0 && workdir !== null && t.every((p) => isInWorkdir(p, workdir));
}

function addsChown(base: Instruction | undefined, head: Instruction): boolean {
  if (base?.keyword !== "COPY" || head.keyword !== "COPY" || base.args.includes("--chown=")) return false;
  const rest = tokens(head.args);
  const at = rest.findIndex((t) => t.startsWith("--chown="));
  if (at < 0) return false;
  const [flag] = rest.splice(at, 1);
  return isNonRoot(flag.slice("--chown=".length)) && rest.join(" ") === base.args;
}

function checkRootUser(base: Instruction[], head: Instruction[]): string[] {
  const out: string[] = [];
  let next = 0;
  head.forEach((h, i) => {
    if (same(base[next], h) || addsChown(base[next], h)) next++;
    else if (h.keyword === "USER" && isNonRoot(h.args)) return;
    else if (!isWorkdirChown(h, workdirAt(head, i))) out.push(`only a non-root USER and chown of the working directory may be added: ${show(h)}`);
  });
  if (next < base.length) out.push(`removes or changes an instruction: ${show(base[next])}`);
  const user = head.filter((i) => i.keyword === "USER").at(-1);
  if (!user || !isNonRoot(user.args)) out.push("the final image must run as a non-root user");
  return out;
}

/** Every way `head` goes beyond the change allowed for the finding's rule; empty means it may be built. */
export function checkDockerfileFix(baseText: string, headText: string, finding: Pick<FindingRecord, "rule" | "line_range">): string[] {
  let base: ParsedDockerfile;
  let head: ParsedDockerfile;
  try {
    base = parseDockerfile(baseText);
    head = parseDockerfile(headText);
  } catch (err) {
    return [`Dockerfile not understood: ${err instanceof Error ? err.message : String(err)}`];
  }
  const at = locate(base, finding);
  if (typeof at === "string") return [at];
  const out: string[] = [];
  if (base.directives.join("\n") !== head.directives.join("\n")) out.push("changes a Dockerfile parser directive");
  const b = base.instructions;
  const h = head.instructions;
  if (finding.rule === ROOT_USER_RULE) out.push(...checkRootUser(b, h));
  else if (finding.rule === INSTALL_SCRIPTS_RULE) out.push(...checkInstallScripts(b, h, at));
  else out.push(...checkBroadCopy(b, h, at));
  return out.map((v) => `Dockerfile: ${v}`);
}

/** checkDockerfileFix on two committed versions of the Dockerfile. */
export function checkDockerfileCommit(repoDir: string, baseRef: string, headRef: string, finding: Pick<FindingRecord, "rule" | "line_range">): string[] {
  const read = (ref: string): string =>
    execFileSync(gitBin(), ["-C", repoDir, "show", `${ref}:${DOCKERFILE}`], { encoding: "utf8", timeout: 60_000, env: safeEnv() });
  return checkDockerfileFix(read(baseRef), read(headRef), finding);
}

/** What Tirion is told for each rule: the same shapes checkDockerfileFix accepts. */
export function dockerfileFixAdvice(rule: string): string[] {
  const common = [
    "- Do not run docker. The crew builds the image from your Dockerfile, then runs the full test suite inside it offline, as the image's own user.",
    "- Keep the base image, start command, every other instruction and their order exactly as they are. Add no downloads or packages.",
  ];
  if (rule === ROOT_USER_RULE) {
    return [
      ...common,
      "- Add a USER instruction naming an existing non-root user of the base image (official node images have `node`).",
      "- The tests write a report file into the working directory. If root owns that directory, add `RUN chown <user>:<user> <working directory>` before USER. Do not make it recursive or add --chown to COPY unless the tests need it.",
    ];
  }
  if (rule === INSTALL_SCRIPTS_RULE) return [...common, "- Add only `--ignore-scripts` to the flagged install command."];
  return [
    ...common,
    "- Replace the flagged COPY with COPY instructions that name only the files and folders the start command, the app and its tests need. Read the source and tests to find them.",
    "- No wildcards, `.`, ADD, credentials or environment files. Copying a folder copies its contents, so name the folder in the destination too.",
  ];
}
