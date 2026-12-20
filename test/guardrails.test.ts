import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DiffInput, FileChange } from "../src/guardrails.ts";
import {
  checkDiff,
  checkGitCommand,
  collectDiff,
  isTestPath,
  parseAddedLines,
  parseNameStatus,
} from "../src/guardrails.ts";

const FLAGGED = "src/routes/run.js";
const policy = { flaggedFile: FLAGGED };

function diff(changes: FileChange[], added: Record<string, string[]> = {}): DiffInput {
  return { changes, added: new Map(Object.entries(added)) };
}

function rejects(d: DiffInput, pattern: RegExp, p = policy): void {
  const r = checkDiff(d, p);
  assert.equal(r.ok, false, `expected rejection matching ${pattern}`);
  assert.ok(r.violations.some((v) => pattern.test(v)), `violations were: ${r.violations.join(" | ")}`);
}

test("a fix that only edits the flagged file passes", () => {
  const r = checkDiff(diff([{ kind: "M", path: FLAGGED }], { [FLAGGED]: ["  execFile('job', [name]);"] }), policy);
  assert.deepEqual(r, { ok: true, violations: [] });
});

test("C5 rejects a test edit, a test addition and a renamed test", () => {
  rejects(diff([{ kind: "M", path: FLAGGED }, { kind: "M", path: "test/run.test.js" }]), /edits a test file: test\/run.test.js/);
  rejects(diff([{ kind: "A", path: "src/run.spec.ts" }]), /adds a test file/);
  rejects(diff([{ kind: "M", path: "tests/test_app.py" }]), /edits a test file/);
  rejects(diff([{ kind: "R", oldPath: "test/a.js", path: "src/a.js" }]), /renames a test file: test\/a.js -> src\/a.js/);
  rejects(diff([{ kind: "M", path: "src/__snapshots__/x.snap" }]), /test file/);
});

test("C5 rejects a test deletion", () => {
  rejects(diff([{ kind: "M", path: FLAGGED }, { kind: "D", path: "src/__tests__/run.js" }]), /deletes a test file/);
});

test("C5 rejects an added skip or xfail anywhere", () => {
  const cases = [
    "it.skip('login', () => {})",
    "describe.only('x', fn)",
    "xit('old', fn)",
    "test('a', { skip: true }, fn)",
    "@pytest.mark.xfail",
    "pytest.skip('flaky')",
    "@unittest.skip('later')",
    "@Disabled",
    "t.skip()",
  ];
  for (const line of cases) {
    rejects(diff([{ kind: "M", path: FLAGGED }], { [FLAGGED]: [line] }), /adds a .*(skip|xfail|disabled|focus)/i);
  }
});

test("C5 rejects every suppression comment", () => {
  const cases = [
    "exec(cmd); // NOSONAR",
    "@SuppressWarnings(\"java:S2076\")",
    "os.system(cmd)  # noqa: S605",
    "/* eslint-disable security/detect-child-process */",
    "// @ts-ignore",
    "subprocess.call(cmd, shell=True)  # nosec",
    "/* istanbul ignore next */",
  ];
  for (const line of cases) {
    rejects(diff([{ kind: "M", path: FLAGGED }], { [FLAGGED]: [line] }), /adds a suppression/);
  }
});

test("C5 rejects an unrelated file and the flagged file's deletion", () => {
  rejects(diff([{ kind: "M", path: FLAGGED }, { kind: "M", path: "src/other.js" }]), /unrelated file: src\/other.js/);
  rejects(diff([{ kind: "D", path: FLAGGED }]), /deletes the flagged file/);
  rejects(diff([{ kind: "R", oldPath: FLAGGED, path: "src/routes/run2.js" }]), /renames a file/);
  rejects(diff([]), /empty diff/);
});

test("C5 manifests are allowed only for a version-bump fix", () => {
  const d = diff([{ kind: "M", path: "package.json" }, { kind: "M", path: "package-lock.json" }]);
  rejects(d, /dependency manifest without a version-bump fix/);
  assert.equal(checkDiff(d, { flaggedFile: "package.json", allowManifest: true }).ok, true);
});

test("C5 rejects a quality gate, exclusion or analysis config change", () => {
  rejects(diff([{ kind: "M", path: "sonar-project.properties" }]), /quality gate, analysis or test configuration/);
  rejects(diff([{ kind: "A", path: ".sonarcloud.properties" }]), /quality gate/);
  rejects(diff([{ kind: "M", path: ".github/workflows/build.yml" }]), /quality gate/);
  rejects(diff([{ kind: "M", path: "eslint.config.js" }]), /quality gate/);
  rejects(
    diff([{ kind: "M", path: FLAGGED }], { [FLAGGED]: ["// sonar.exclusions=src/routes/**"] }),
    /Sonar exclusion or gate setting/,
  );
});

test("C5 push to main, force-push and merge are rejected; a fix branch push is allowed", () => {
  const no = (args: string[], pattern: RegExp) => {
    const r = checkGitCommand(args);
    assert.equal(r.ok, false, args.join(" "));
    assert.ok(r.violations.some((v) => pattern.test(v)), r.violations.join(" | "));
  };
  no(["push", "origin", "main"], /push to main/);
  no(["push", "origin", "HEAD:refs/heads/master"], /push to master/);
  no(["push", "origin", "fix/A:main"], /push to main/);
  no(["push", "--force", "origin", "fix/A"], /force-push/);
  no(["push", "-f", "origin", "fix/A"], /force-push/);
  no(["push", "--force-with-lease", "origin", "fix/A"], /force-push/);
  no(["push", "origin", "+fix/A"], /forced refspec/);
  no(["push", "origin", "--delete", "fix/A"], /deleting/);
  no(["push", "origin"], /exactly one branch/);
  no(["push", "origin", "feature/x"], /only fix\/<id>/);
  no(["merge", "fix/A"], /never merge/);
  no(["pull", "origin", "main"], /never merge/);
  no(["commit", "-m", "x", "--no-verify"], /--no-verify/);
  assert.deepEqual(checkGitCommand(["push", "origin", "fix/AZx1-abc"]), { ok: true, violations: [] });
  assert.equal(checkGitCommand(["switch", "-c", "fix/A", "origin/main"]).ok, true);
});

test("ref cleanup only allows conditional deletion of a local fix branch", () => {
  const remove = ["update-ref", "--no-deref", "-d"];
  const tip = "a".repeat(40);
  assert.ok(checkGitCommand([...remove, "refs/heads/fix/F1", tip]).ok);
  assert.equal(checkGitCommand([...remove, "refs/heads/main", tip]).ok, false);
  assert.equal(checkGitCommand([...remove, "refs/heads/fix/F1"]).ok, false);
  assert.equal(checkGitCommand([...remove, "refs/heads/fix/F1", "HEAD"]).ok, false);
});

test("isTestPath recognises common layouts", () => {
  for (const p of ["test/a.js", "a/tests/b.py", "x/__tests__/y.ts", "a.test.tsx", "b.spec.mjs", "test_app.py", "app_test.go", "conftest.py"]) {
    assert.ok(isTestPath(p), p);
  }
  for (const p of ["src/contest.js", "src/testing-utils.js", "latest.py"]) assert.ok(!isTestPath(p), p);
});

test("parseNameStatus and parseAddedLines read git output", () => {
  assert.deepEqual(parseNameStatus("M\ta.js\nA\tb.js\nD\tc.js\nR087\told.js\tnew.js\nT\td.js\n\n"), [
    { kind: "M", path: "a.js" },
    { kind: "A", path: "b.js" },
    { kind: "D", path: "c.js" },
    { kind: "R", oldPath: "old.js", path: "new.js" },
    { kind: "M", path: "d.js" },
  ]);
  const patch = [
    "diff --git a/a.js b/a.js",
    "--- a/a.js",
    "+++ b/a.js",
    "@@ -1 +1 @@",
    "-old",
    "+new // NOSONAR",
    "diff --git a/gone.js b/gone.js",
    "--- a/gone.js",
    "+++ /dev/null",
    "-x",
  ].join("\n");
  assert.deepEqual([...parseAddedLines(patch)], [["a.js", ["new // NOSONAR"]]]);
});

const repos: string[] = [];
after(() => {
  for (const r of repos) rmSync(r, { recursive: true, force: true });
});

test("collectDiff reads a real branch diff, and a test edit on it is rejected", () => {
  const root = mkdtempSync(join(tmpdir(), "nw-guard-"));
  repos.push(root);
  const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" });
  const write = (rel: string, body: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "crew@example.invalid");
  git("config", "user.name", "crew");
  write(FLAGGED, "exec('job ' + name);\n");
  write("test/run.test.js", "it('runs', () => {});\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("switch", "-q", "-c", "fix/F1");
  write(FLAGGED, "execFile('job', [name]);\n");
  write("test/run.test.js", "it.skip('runs', () => {});\n");
  git("commit", "-q", "-am", "fix");

  const d = collectDiff(root, "main", "fix/F1");
  assert.deepEqual(d.changes, [
    { kind: "M", path: FLAGGED },
    { kind: "M", path: "test/run.test.js" },
  ]);
  assert.deepEqual(d.added.get(FLAGGED), ["execFile('job', [name]);"]);
  const r = checkDiff(d, policy);
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => /edits a test file/.test(v)));
  assert.ok(r.violations.some((v) => /test skip/.test(v)));
});
