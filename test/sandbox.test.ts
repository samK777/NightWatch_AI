import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxConfig } from "../src/sandbox.ts";
import { buildDockerArgs, DEFAULT_LIMITS, gitArchive, runTestsInSandbox } from "../src/sandbox.ts";

const IMAGE = process.env.NW_SANDBOX_TEST_IMAGE ?? "alpine:3.20";

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}
const HAVE_DOCKER = dockerAvailable();
if (!HAVE_DOCKER && process.env.NW_REQUIRE_DOCKER === "1") {
  throw new Error(`NW_REQUIRE_DOCKER=1 but docker or image ${IMAGE} is not available`);
}
const live = HAVE_DOCKER ? {} : { skip: `docker or ${IMAGE} not available (set NW_REQUIRE_DOCKER=1 to fail instead)` };

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function gitRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "nw-host-"));
  roots.push(root);
  const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "crew@example.invalid");
  git("config", "user.name", "crew");
  writeFileSync(join(root, "app.txt"), "original\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return root;
}

function cfg(over: Partial<SandboxConfig>): SandboxConfig {
  return { image: IMAGE, testCommand: "true", timeoutMs: 30_000, cpus: "1", memory: "256m", ...over };
}

function leftoverContainers(): string {
  return execFileSync("docker", ["ps", "-aq", "--filter", "name=nw-sandbox-"], { encoding: "utf8" }).trim();
}

test("buildDockerArgs sets no network, caps, no privileges, no host mounts and no pulls", () => {
  const args = buildDockerArgs("n1", cfg({ testCommand: "npm test", prepareCommand: "ln -s /deps/node_modules ." }));
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(after("--network"), "none");
  assert.equal(after("--cpus"), "1");
  assert.equal(after("--memory"), "256m");
  assert.equal(after("--memory-swap"), "256m");
  assert.equal(after("--pids-limit"), String(DEFAULT_LIMITS.pidsLimit));
  assert.equal(after("--cap-drop"), "ALL");
  assert.equal(after("--security-opt"), "no-new-privileges");
  assert.equal(after("--pull"), "never");
  assert.equal(after("--name"), "n1");
  assert.ok(args.includes("-i"), "the copy arrives on stdin");
  assert.ok(!args.includes("-v") && !args.includes("--mount") && !args.includes("--volume"), "nothing from the host is mounted");
  assert.equal(
    args.at(-1),
    "mkdir -p /work && tar -x -o -f - -C /work && cd /work && ln -s /deps/node_modules . && npm test",
  );
  const plain = buildDockerArgs("n", cfg({ testCommand: "pytest", pidsLimit: 64 }));
  assert.equal(plain.at(-1), "mkdir -p /work && tar -x -o -f - -C /work && cd /work && pytest");
  assert.equal(plain[plain.indexOf("--pids-limit") + 1], "64");
});

test("gitArchive holds the ref's tracked files only", () => {
  const root = gitRepo();
  writeFileSync(join(root, "untracked.txt"), "x");
  const listing = execFileSync("tar", ["-t", "-f", "-"], { input: gitArchive(root, "main"), encoding: "utf8" });
  assert.deepEqual(listing.trim().split("\n"), ["app.txt"]);
});

test("a bad ref or a missing docker binary comes back as an error, never a throw", async () => {
  const root = gitRepo();
  const badRef = await runTestsInSandbox(root, "no-such-ref", cfg({}));
  assert.equal(badRef.status, "error");
  assert.match(badRef.error ?? "", /could not copy no-such-ref/);
  const noDocker = await runTestsInSandbox(root, "main", cfg({ dockerBin: "/nonexistent/docker" }));
  assert.equal(noDocker.status, "error");
  assert.match(noDocker.error ?? "", /ENOENT/);
  const unsafe = await runTestsInSandbox(root, "main", cfg({ junitPath: "../escape.xml" }));
  assert.equal(unsafe.status, "error");
  assert.match(unsafe.error ?? "", /repo-relative/);
});

test("D9 no network: the container has no non-loopback IPv4 or IPv6 routes", live, async () => {
  // procfs can report a zero file size even when routes are present. Read the actual entries.
  const command = [
    `awk 'NR > 1 && $1 != "lo" { exit 1 }' /proc/net/route`,
    `(test ! -e /proc/net/ipv6_route || awk '$NF != "lo" { exit 1 }' /proc/net/ipv6_route)`,
    "echo NO_NETWORK_ROUTES",
  ].join(" && ");
  const r = await runTestsInSandbox(gitRepo(), "main", cfg({ testCommand: command }));
  assert.equal(r.status, "completed", r.outputTail);
  assert.equal(r.exitCode, 0);
  assert.equal(r.outputTail.trim(), "NO_NETWORK_ROUTES");
  assert.equal(leftoverContainers(), "");
});

test("D9 killed at the timeout, and the container is gone", live, async () => {
  const t0 = Date.now();
  const r = await runTestsInSandbox(gitRepo(), "main", cfg({ testCommand: "sleep 120", timeoutMs: 3000 }));
  assert.equal(r.status, "timeout");
  assert.equal(r.exitCode, null);
  assert.ok(Date.now() - t0 < 60_000, "returned well before the command would have finished");
  assert.equal(leftoverContainers(), "", "no sandbox container left behind");
});

test("D9 host repo untouched even when the tests wipe the working copy", live, async () => {
  const root = gitRepo();
  const r = await runTestsInSandbox(root, "main", cfg({ testCommand: "cat app.txt && rm -rf /work/* && echo changed > /work/new.txt && ls /work" }));
  assert.equal(r.status, "completed", r.outputTail);
  assert.equal(r.outputTail.trim(), "original\nnew.txt", "the container saw the copy, then wiped it");
  assert.equal(readFileSync(join(root, "app.txt"), "utf8"), "original\n");
  assert.ok(!existsSync(join(root, "new.txt")));
  assert.equal(execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" }), "");
  assert.equal(leftoverContainers(), "");
});

test("exit codes and the JUnit report come back from the container", live, async () => {
  const xml = '<testsuite><testcase classname=\\"s\\" name=\\"ok\\"/><testcase classname=\\"s\\" name=\\"bad\\"><failure/></testcase></testsuite>';
  const r = await runTestsInSandbox(gitRepo(), "main", cfg({ testCommand: `printf '%s' "${xml}" > report.xml; exit 3`, junitPath: "report.xml" }));
  assert.equal(r.status, "completed");
  assert.equal(r.exitCode, 3);
  assert.deepEqual(Object.fromEntries(r.tests ?? []), { "s::ok": "passed", "s::bad": "failed" });
  const noReport = await runTestsInSandbox(gitRepo(), "main", cfg({ junitPath: "missing.xml" }));
  assert.equal(noReport.tests, null);
  assert.equal(leftoverContainers(), "");
});

test("a missing image is a sandbox error, not a test failure", live, async () => {
  const r = await runTestsInSandbox(gitRepo(), "main", cfg({ image: "nightwatch-no-such-image:never" }));
  assert.equal(r.status, "error");
  assert.equal(r.exitCode, 125);
  assert.match(r.error ?? "", /could not start the container/);
});
