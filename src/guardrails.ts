/**
 * Diff guard rails (E5). Every fix branch's diff passes through checkDiff before tests or audit;
 * every git command the crew runs passes through checkGitCommand. Any violation rejects the fix.
 *
 * Hard rules enforced here:
 *  - never modify, add, delete, skip, xfail or weaken a test;
 *  - no suppression comments (NOSONAR, @SuppressWarnings, # noqa, eslint-disable, ...);
 *  - never touch the quality gate, quality profile, exclusions or analysis config;
 *  - touch only the flagged file, plus the dependency manifest when the fix is a version bump;
 *  - no push to main, no merge, no force-push.
 */
import { execFileSync } from "node:child_process";
import { gitBin, safeEnv } from "./paths.ts";

export type ChangeKind = "A" | "M" | "D" | "R";

export interface FileChange {
  kind: ChangeKind;
  path: string;
  /** For renames, the old path. */
  oldPath?: string;
}

export interface DiffInput {
  changes: FileChange[];
  /** Added lines per path (without the leading "+"). */
  added: Map<string, string[]>;
}

export interface DiffPolicy {
  /** The only source file the fix may touch. */
  flaggedFile: string;
  /** True when the fix is a dependency version bump, which may also touch manifests and lockfiles. */
  allowManifest?: boolean;
}

export interface GuardResult {
  ok: boolean;
  violations: string[];
}

/** Each pattern is anchored on its own, so no anchor sits in an ungrouped alternation. */
const TEST_PATH_RES: readonly RegExp[] = [
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|__snapshots__|spec|e2e|cypress|fixtures)\//i,
  /(?:^|\/)test_[^/]*\.py$/i,
  /_test\.(?:py|go)$/i,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i,
  /(?:^|\/)conftest\.py$/i,
  /\.snap$/i,
];

const MANIFESTS = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "requirements.txt",
  "pyproject.toml",
  "poetry.lock",
  "Pipfile",
  "Pipfile.lock",
  "go.mod",
  "go.sum",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Gemfile",
  "Gemfile.lock",
  "Cargo.toml",
  "Cargo.lock",
]);

const ANALYSIS_CONFIG_RE =
  /(^|\/)(sonar-project\.properties|\.sonarcloud\.properties|\.sonarlint\/.*|\.eslintrc(\.[a-z]+)?|eslint\.config\.[cm]?[jt]s|\.eslintignore|\.semgrepignore|\.bandit|setup\.cfg|tox\.ini|\.flake8|\.github\/workflows\/.*|\.gitlab-ci\.yml|jest\.config\.[cm]?[jt]s|vitest\.config\.[cm]?[jt]s|pytest\.ini|\.mocharc(\.[a-z]+)?)$/i;

const SUPPRESSION_RES: Array<[RegExp, string]> = [
  [/NOSONAR/i, "NOSONAR"],
  [/@SuppressWarnings/, "@SuppressWarnings"],
  [/#\s*noqa\b/i, "# noqa"],
  [/eslint-disable/i, "eslint-disable"],
  [/@ts-ignore|@ts-expect-error|@ts-nocheck/, "TypeScript suppression"],
  [/#\s*nosec\b|\/\/\s*nosec\b/i, "nosec"],
  [/#\s*type:\s*ignore/i, "type: ignore"],
  [/#\s*pylint:\s*disable/i, "pylint: disable"],
  [/istanbul\s+ignore|c8\s+ignore|v8\s+ignore/i, "coverage ignore"],
  [/sonar\.(issue\.ignore|exclusions|coverage\.exclusions|cpd\.exclusions|test\.exclusions|qualitygate)/i, "Sonar exclusion or gate setting"],
];

const SKIP_RES: Array<[RegExp, string]> = [
  [/\b(it|test|describe|suite|context)\.(skip|todo|only)\s*\(/, "test skip/only"],
  [/\b(xit|xtest|xdescribe|fit|fdescribe)\s*\(/, "test skip/focus"],
  [/\{\s*skip\s*:\s*(true|['"`])/, "test skip option"],
  [/\bt\.(skip|todo)\s*\(/, "test skip"],
  [/pytest\.mark\.(skip|skipif|xfail)|pytest\.(skip|xfail)\s*\(/, "pytest skip/xfail"],
  [/@unittest\.(skip|expectedFailure)|unittest\.skip/, "unittest skip"],
  [/@(Disabled|Ignore)\b/, "JUnit disabled"],
];

export function isTestPath(path: string): boolean {
  return TEST_PATH_RES.some((re) => re.test(path));
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function checkDiff(diff: DiffInput, policy: DiffPolicy): GuardResult {
  const violations: string[] = [];
  if (diff.changes.length === 0) violations.push("empty diff: the fix changed nothing");

  for (const c of diff.changes) {
    const paths = c.oldPath ? [c.oldPath, c.path] : [c.path];
    if (paths.some(isTestPath)) {
      const verb = { A: "adds", M: "edits", D: "deletes", R: "renames" }[c.kind];
      violations.push(`${verb} a test file: ${paths.join(" -> ")}`);
      continue;
    }
    if (paths.some((p) => ANALYSIS_CONFIG_RE.test(p))) {
      violations.push(`changes quality gate, analysis or test configuration: ${c.path}`);
      continue;
    }
    if (c.kind === "D" && c.path === policy.flaggedFile) {
      violations.push(`deletes the flagged file: ${c.path}`);
      continue;
    }
    if (c.kind === "R") {
      violations.push(`renames a file: ${c.oldPath} -> ${c.path}`);
      continue;
    }
    if (c.path === policy.flaggedFile) continue;
    if (MANIFESTS.has(basename(c.path))) {
      if (!policy.allowManifest) violations.push(`changes a dependency manifest without a version-bump fix: ${c.path}`);
      continue;
    }
    violations.push(`touches an unrelated file: ${c.path}`);
  }

  for (const [path, lines] of diff.added) {
    for (const line of lines) {
      for (const [re, label] of SUPPRESSION_RES) {
        if (re.test(line)) violations.push(`adds a suppression (${label}) in ${path}: ${line.trim()}`);
      }
      for (const [re, label] of SKIP_RES) {
        if (re.test(line)) violations.push(`adds a ${label} in ${path}: ${line.trim()}`);
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

const PROTECTED_BRANCHES = new Set(["main", "master"]);

/**
 * Allows only the git commands the crew needs, and never a merge, a force-push, or a push
 * that is not a single fix/<id> branch.
 */
export function checkGitCommand(args: string[]): GuardResult {
  const violations: string[] = [];
  const [sub, ...rest] = args;
  if (sub === "merge" || sub === "rebase" || sub === "cherry-pick" || sub === "pull") {
    violations.push(`git ${sub} is not allowed: agents never merge`);
  }
  if (sub === "update-ref") {
    const [mode, operation, ref, tip] = rest;
    if (rest.length !== 4 || mode !== "--no-deref" || operation !== "-d" ||
        !/^refs\/heads\/fix\/[\w.-]+$/.test(ref) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip)) {
      violations.push("update-ref requires a local fix branch and its expected commit");
    }
  }
  if (sub === "push") {
    if (rest.some((a) => a === "-f" || a === "--force" || a.startsWith("--force-") || a === "--mirror" || a === "--all")) {
      violations.push("force-push, --mirror and --all pushes are not allowed");
    }
    if (rest.some((a) => a === "--delete" || a === "-d")) {
      violations.push("deleting remote branches with push is not allowed");
    }
    const refs = rest.filter((a) => !a.startsWith("-")).slice(1);
    if (refs.length !== 1) {
      violations.push("push must name exactly one branch: git push <remote> fix/<id>");
    }
    for (const ref of refs) {
      if (ref.startsWith("+")) violations.push(`forced refspec is not allowed: ${ref}`);
      const dest = ref.replace(/^\+/, "").split(":").pop() as string;
      const name = dest.replace(/^refs\/heads\//, "");
      if (PROTECTED_BRANCHES.has(name) || name === "HEAD") violations.push(`push to ${name} is not allowed`);
      else if (!name.startsWith("fix/")) violations.push(`crew pushes only fix/<id> branches, not ${name}`);
    }
  }
  if ((sub === "commit" || sub === "reset") && rest.includes("--no-verify")) {
    violations.push("--no-verify is not allowed");
  }
  return { ok: violations.length === 0, violations };
}

/** Parses `git diff --name-status -M` output. */
export function parseNameStatus(text: string): FileChange[] {
  const out: FileChange[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    const code = parts[0][0];
    if (code === "R" || code === "C") out.push({ kind: "R", oldPath: parts[1], path: parts[2] });
    else if (code === "A" || code === "D") out.push({ kind: code, path: parts[1] });
    else out.push({ kind: "M", path: parts[1] });
  }
  return out;
}

/** Added lines per file from a unified diff (`git diff -U0`). */
export function parseAddedLines(patch: string): Map<string, string[]> {
  const added = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4);
      current = p === "/dev/null" ? null : p.replace(/^b\//, "");
      if (current && !added.has(current)) added.set(current, []);
    } else if (current && line.startsWith("+")) {
      (added.get(current) as string[]).push(line.slice(1));
    }
  }
  return added;
}

/** Reads the diff between base and head from a local git checkout. */
export function collectDiff(repoDir: string, base: string, head: string): DiffInput {
  const git = (...a: string[]) =>
    execFileSync(gitBin(), ["-C", repoDir, ...a], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 60_000, env: safeEnv() });
  return {
    changes: parseNameStatus(git("diff", "--name-status", "-M", `${base}...${head}`)),
    added: parseAddedLines(git("diff", "-U0", "--no-color", "--no-ext-diff", `${base}...${head}`)),
  };
}
