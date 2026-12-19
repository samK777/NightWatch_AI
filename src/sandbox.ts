/**
 * Docker sandbox (E3): runs the target repo's ONE-command test suite on a throwaway copy of a git ref.
 *
 *  - throwaway copy: `git archive <ref>` is streamed into the container's own filesystem on stdin.
 *    Nothing from the host is mounted, so the host checkout cannot be written, and the copy dies
 *    with the container (docker rm -f, always);
 *  - --network none, CPU, memory and PID caps, all capabilities dropped, no-new-privileges, no pulls;
 *  - hard timeout: the container is killed (docker kill) and the run reported as "timeout";
 *  - the JUnit report, if any, is copied out with `docker cp` before the container is removed.
 *
 * Dependencies cannot be installed without network, so the target's image must already hold them
 * (see `prepareCommand`, e.g. linking a pre-installed node_modules into /work).
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { TestRun } from "./regression.ts";
import { parseJUnit } from "./regression.ts";
import { gitBin, safeEnv, tarBin } from "./paths.ts";

export interface SandboxConfig {
  /** Docker image with the target's toolchain (including tar) and dependencies pre-installed. */
  image: string;
  /** The target's one-command test, run with `sh -c` in /work. */
  testCommand: string;
  /** Optional command run first inside the container, also offline. */
  prepareCommand?: string;
  /** Repo-relative path of the JUnit report the test command writes, if any. */
  junitPath?: string;
  timeoutMs: number;
  cpus: string;
  memory: string;
  pidsLimit?: number;
  dockerBin?: string;
}

export const DEFAULT_LIMITS = { cpus: "2", memory: "2g", pidsLimit: 512, timeoutMs: 15 * 60_000 };

const OUTPUT_TAIL = 4000;
/** `docker run` exits 125 when the daemon fails, e.g. a missing image. */
const DOCKER_DAEMON_ERROR = 125;
const DOCKER_CALL_TIMEOUT_MS = 60_000;

export function buildDockerArgs(name: string, cfg: SandboxConfig): string[] {
  const steps = ["mkdir -p /work", "tar -x -o -f - -C /work", "cd /work"];
  if (cfg.prepareCommand) steps.push(cfg.prepareCommand);
  steps.push(cfg.testCommand);
  return [
    "run",
    "-i",
    "--pull",
    "never",
    "--name",
    name,
    "--network",
    "none",
    "--cpus",
    cfg.cpus,
    "--memory",
    cfg.memory,
    "--memory-swap",
    cfg.memory,
    "--pids-limit",
    String(cfg.pidsLimit ?? DEFAULT_LIMITS.pidsLimit),
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "-e",
    "CI=true",
    cfg.image,
    "sh",
    "-c",
    steps.join(" && "),
  ];
}

/** The tracked files of `ref` as a tar archive; reads the repo, writes nothing. */
export function gitArchive(repoDir: string, ref: string): Buffer {
  return execFileSync(gitBin(), ["-C", repoDir, "archive", "--format=tar", ref], {
    maxBuffer: 512 * 1024 * 1024,
    timeout: 120_000,
    env: safeEnv(),
  });
}

function tail(s: string): string {
  return s.length > OUTPUT_TAIL ? s.slice(-OUTPUT_TAIL) : s;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function safeRelative(path: string): boolean {
  return !path.startsWith("/") && !path.split("/").includes("..");
}

/** Reads one file out of a stopped container, or null if it is not there. */
function copyOut(docker: string, name: string, path: string): string | null {
  try {
    const tar = execFileSync(docker, ["cp", `${name}:/work/${path}`, "-"], {
      maxBuffer: 64 * 1024 * 1024,
      timeout: DOCKER_CALL_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return execFileSync(tarBin(), ["-x", "-O", "-f", "-"], { input: tar, encoding: "utf8", timeout: DOCKER_CALL_TIMEOUT_MS, env: safeEnv() });
  } catch {
    return null;
  }
}

function removeContainer(docker: string, name: string): void {
  try {
    execFileSync(docker, ["rm", "-f", name], { stdio: "ignore", timeout: DOCKER_CALL_TIMEOUT_MS });
  } catch {
    // Never created, or already gone.
  }
}

/** Runs the test command for one ref. Never throws: failures come back as status "error". */
export async function runTestsInSandbox(repoDir: string, ref: string, cfg: SandboxConfig): Promise<TestRun> {
  const started = Date.now();
  const docker = cfg.dockerBin ?? "docker";
  const fail = (error: string, output = "", exitCode: number | null = null): TestRun => ({
    status: "error",
    exitCode,
    durationMs: Date.now() - started,
    tests: null,
    outputTail: tail(output),
    error,
  });
  if (cfg.junitPath && !safeRelative(cfg.junitPath)) return fail(`junitPath must be repo-relative: ${cfg.junitPath}`);
  let archive: Buffer;
  try {
    archive = gitArchive(repoDir, ref);
  } catch (err) {
    return fail(`could not copy ${ref}: ${message(err)}`);
  }
  const name = `nw-sandbox-${randomUUID()}`;
  try {
    const r = await runContainer(docker, buildDockerArgs(name, cfg), name, archive, cfg.timeoutMs);
    const durationMs = Date.now() - started;
    if (r.spawnError) return fail(r.spawnError, r.output);
    if (r.timedOut) return { status: "timeout", exitCode: null, durationMs, tests: null, outputTail: tail(r.output) };
    if (r.code === DOCKER_DAEMON_ERROR) return fail("docker could not start the container", r.output, r.code);
    let tests: TestRun["tests"] = null;
    if (cfg.junitPath) {
      const report = copyOut(docker, name, cfg.junitPath);
      if (report !== null) tests = parseJUnit(report, "by-order");
    }
    return { status: "completed", exitCode: r.code, durationMs, tests, outputTail: tail(r.output) };
  } finally {
    removeContainer(docker, name);
  }
}

interface ContainerResult {
  code: number | null;
  output: string;
  timedOut: boolean;
  spawnError?: string;
}

function runContainer(docker: string, args: string[], name: string, stdin: Buffer, timeoutMs: number): Promise<ContainerResult> {
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(docker, args, { stdio: ["pipe", "pipe", "pipe"] });
    const collect = (b: Buffer) => {
      output = tail(output + b.toString("utf8"));
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    // The container may exit before reading all of stdin; that shows up in its exit code instead.
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        execFileSync(docker, ["kill", name], { stdio: "ignore", timeout: DOCKER_CALL_TIMEOUT_MS });
      } catch {
        // The container may already be gone; the client is killed below either way.
      }
      child.kill("SIGKILL");
    }, timeoutMs);
    const finish = (r: ContainerResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    child.on("error", (err) => finish({ code: null, output, timedOut: false, spawnError: err.message }));
    child.on("close", (code) => finish({ code, output, timedOut }));
  });
}
