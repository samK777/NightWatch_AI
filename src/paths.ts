/**
 * Shared guards for file paths and child processes.
 *
 *  - ids that end up in file names (finding ids, run ids, branch-derived names) are checked against a
 *    strict allowlist, and every path built from them is resolved and checked to stay inside its base;
 *  - folders handed in from the command line (state, runs) must sit under the working directory or the
 *    OS temp folder;
 *  - child processes get a fixed PATH of fixed system directories, and the binaries they run (git, tar)
 *    are resolved once to absolute paths in those directories, never looked up through the caller's PATH.
 */
import { accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";

export const DEFAULT_STATE_DIR = ".nightwatch/state";

/**
 * Absolute path of an executable: `command` itself when it contains a slash, else the first match in the
 * absolute directories of `env.PATH`. Null when nothing executable is found.
 */
export function findExecutable(command: string, env: NodeJS.ProcessEnv): string | null {
  const ok = (p: string): boolean => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (command.includes("/") || isAbsolute(command)) return ok(command) ? command : null;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir && isAbsolute(dir) && ok(join(dir, command))) return join(dir, command);
  }
  return null;
}

/** CLI input may select a trusted Tirion, never supply a path to probe or execute. */
export function resolveTirion(requested: string, env: NodeJS.ProcessEnv): string | null {
  const configured = env.NIGHTWATCH_TIRION_BIN?.trim();
  if (configured && configured !== "tirion") {
    if (!isAbsolute(configured) || requested !== configured) return null;
    return findExecutable(configured, env);
  }
  const installed = findExecutable("tirion", env);
  return requested === "tirion" || requested === installed ? installed : null;
}
/** Characters allowed in an id used as (part of) a file name. */
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const UNSAFE_ID_CHARS_RE = /[^A-Za-z0-9._-]+/g;
const MAX_ID_LENGTH = 200;

export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

/** True for a non-empty id of [A-Za-z0-9._-] only, with no "..", that is not "." itself. */
export function isSafeId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length <= MAX_ID_LENGTH &&
    SAFE_ID_RE.test(id) &&
    id !== "." &&
    !id.includes("..")
  );
}

/** Returns id when it is safe (see isSafeId), else throws UnsafePathError naming what it is. */
export function assertSafeId(kind: string, id: unknown): string {
  if (!isSafeId(id)) throw new UnsafePathError(`${kind} ${JSON.stringify(id)} is not a safe id ([A-Za-z0-9._-], no "..")`);
  return id;
}

/**
 * A safe file stem from any id: runs of other characters become "-", leading "-" and "." are dropped and
 * ".." runs are collapsed; `fallback` when nothing usable is left.
 */
export function safeStem(id: string, fallback: string): string {
  let stem = id.replace(UNSAFE_ID_CHARS_RE, "-");
  let start = 0;
  while (start < stem.length && (stem[start] === "-" || stem[start] === ".")) start++;
  stem = stem.slice(start);
  while (stem.includes("..")) stem = stem.split("..").join(".");
  if (stem.length > MAX_ID_LENGTH) stem = stem.slice(0, MAX_ID_LENGTH);
  return isSafeId(stem) ? stem : assertSafeId("fallback stem", fallback);
}

function within(base: string, target: string): boolean {
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
}

/**
 * base/name, resolved, after checking that name is a single safe file name and the result stays inside
 * base. Throws UnsafePathError otherwise.
 */
export function resolveInside(base: string, name: string): string {
  const root = resolve(base);
  if (isAbsolute(name) || name.includes("/") || name.includes("\\") || name === "." || name.includes("..")) {
    throw new UnsafePathError(`${JSON.stringify(name)} is not a plain file name`);
  }
  const full = resolve(root, name);
  if (full === root || !within(root, full)) throw new UnsafePathError(`${JSON.stringify(name)} escapes ${root}`);
  return full;
}

/** Folders a caller-supplied directory may live under: the working directory and the OS temp folder. */
export function allowedRoots(): string[] {
  return [resolve(process.cwd()), resolve(tmpdir())];
}

/**
 * The absolute form of a caller-supplied directory, after checking that it is inside one of `roots`
 * (default: the working directory or the OS temp folder). Throws UnsafePathError otherwise.
 */
export function resolveAllowedDir(dir: string, roots: string[] = allowedRoots()): string {
  if (typeof dir !== "string" || dir === "" || dir.includes("\0")) throw new UnsafePathError("directory must be a non-empty path");
  const full = resolve(dir);
  for (const root of roots) {
    if (within(resolve(root), full)) return full;
  }
  throw new UnsafePathError(`${full} is outside the allowed folders (${roots.join(", ")})`);
}

// ---------------------------------------------------------------------------------------------
// Child processes.

/** The only PATH child processes get: fixed system and package-manager directories, never the caller's. */
export const SAFE_PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/** The environment for a child process: the given one with PATH replaced by SAFE_PATH. */
export function safeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, PATH: SAFE_PATH };
}

function isExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Absolute path of a binary found in one of SAFE_PATH's directories (first match wins). Throws when it is
 * in none of them, so a missing tool fails loudly instead of being looked up elsewhere.
 */
export function resolveBin(name: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new UnsafePathError(`${JSON.stringify(name)} is not a binary name`);
  for (const dir of SAFE_PATH.split(":")) {
    const file = join(dir, name);
    if (isExecutable(file)) return file;
  }
  throw new UnsafePathError(`${name} not found in ${SAFE_PATH}`);
}

const binCache = new Map<string, string>();

/** resolveBin, cached per name. */
function cachedBin(name: string): string {
  let file = binCache.get(name);
  if (!file) {
    file = resolveBin(name);
    binCache.set(name, file);
  }
  return file;
}

/** Absolute path of git, resolved once from SAFE_PATH. */
export function gitBin(): string {
  return cachedBin("git");
}

/** Absolute path of tar, resolved once from SAFE_PATH. */
export function tarBin(): string {
  return cachedBin("tar");
}
