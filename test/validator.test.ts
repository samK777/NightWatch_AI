import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FindingRecord } from "../src/contracts.ts";
import { parseResultRecord } from "../src/contracts.ts";
import {
  classifyPath,
  enclosingFunction,
  findEntryPoints,
  importChain,
  relativeImports,
  resolveImport,
  runValidator,
  stripSource,
  validateFinding,
  walkImports,
} from "../src/validator.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "nw-validator-"));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

function finding(file: string, start: number, end = start): FindingRecord {
  return {
    key: "F1",
    rule: "javascript:S2076",
    type: "VULNERABILITY",
    severity: "CRITICAL",
    file,
    line_range: { start, end },
    message: "flagged",
  };
}

// A small app: server -> routes/index -> routes/run (flagged) ; lib/unused.js is never imported.
const APP = {
  "package.json": JSON.stringify({ name: "app", main: "src/server.js" }),
  "src/server.js": [
    "const routes = require('./routes');",
    "// require('./lib/unused') is commented out",
    "routes.mount();",
  ].join("\n"),
  "src/routes/index.js": [
    "import { runJob } from './run.js';",
    "export function mount() {",
    "  runJob('x');",
    "}",
  ].join("\n"),
  "src/routes/run.js": [
    "import { exec } from 'node:child_process';",
    "export function runJob(name) {",
    "  exec('job ' + name);",
    "}",
    "function oldRunner(name) {",
    "  exec('old ' + name);",
    "}",
    "const helper = (x) => {",
    "  return exec(x);",
    "};",
    "const used = (x) => {",
    "  return x;",
    "};",
    "used(1);",
  ].join("\n"),
  "src/lib/unused.js": "export const z = 1;\n",
  "src/notes.py": "print('hi')\n",
};

test("C4 reachable: a finding on an imported file is confirmed with the import chain", () => {
  const root = repo(APP);
  const r = validateFinding(root, finding("src/routes/run.js", 3));
  assert.equal(r.verdict, "confirmed");
  assert.match(r.reason, /reachable from src\/server.js/);
  assert.deepEqual(r.evidence, ["reachable: src/server.js -> src/routes/index.js -> src/routes/run.js"]);
});

test("C4 reachable: a referenced non-exported function is confirmed, top-level code too", () => {
  const root = repo(APP);
  const r = validateFinding(root, finding("src/routes/run.js", 12));
  assert.equal(r.verdict, "confirmed");
  assert.match(r.reason, /function used is referenced/);
  assert.equal(validateFinding(root, finding("src/routes/run.js", 1)).verdict, "confirmed");
});

test("C4 test-only, example and vendored code are low_risk_skip", () => {
  const root = repo(APP);
  const cases: Array<[string, RegExp]> = [
    ["test/run.test.js", /test-only/],
    ["src/__tests__/a.js", /test-only/],
    ["src/routes/run.spec.ts", /test-only/],
    ["examples/demo.js", /example/],
    ["vendor/lib.js", /vendored/],
    ["public/jquery.min.js", /vendored/],
  ];
  for (const [file, reason] of cases) {
    const r = validateFinding(root, finding(file, 1));
    assert.equal(r.verdict, "low_risk_skip", file);
    assert.match(r.reason, reason, file);
  }
  assert.equal(classifyPath("src/contest.js"), null, "a word containing 'test' is not a test path");
});

test("C4 dead code: an unreferenced, unexported function is low_risk_skip", () => {
  const root = repo(APP);
  const decl = validateFinding(root, finding("src/routes/run.js", 6));
  assert.equal(decl.verdict, "low_risk_skip");
  assert.match(decl.reason, /dead code: function oldRunner is never referenced/);
  const arrow = validateFinding(root, finding("src/routes/run.js", 9));
  assert.equal(arrow.verdict, "low_risk_skip");
  assert.match(arrow.reason, /helper/);
});

test("C4 dead code: an exported function is never called dead", () => {
  const root = repo({
    "package.json": JSON.stringify({ main: "index.js" }),
    "index.js": "export function api(x) {\n  return eval(x);\n}\n",
  });
  assert.equal(validateFinding(root, finding("index.js", 2)).verdict, "confirmed");
});

test("C4 needs_human: unreachable file, missing file, unsupported language, stale lines, no entry points", () => {
  const root = repo(APP);
  const unreachable = validateFinding(root, finding("src/lib/unused.js", 1));
  assert.equal(unreachable.verdict, "needs_human");
  assert.match(unreachable.reason, /not reachable/);
  assert.deepEqual(unreachable.evidence, ["entry: src/server.js"]);

  assert.match(validateFinding(root, finding("src/gone.js", 1)).reason, /not found/);
  assert.match(validateFinding(root, finding("src/notes.py", 1)).reason, /JS\/TS files only/);
  assert.match(validateFinding(root, finding("src/routes/run.js", 99)).reason, /past the end/);

  const noEntries = repo({ "a.js": "export const a = 1;\n" });
  const r = validateFinding(noEntries, finding("a.js", 1));
  assert.equal(r.verdict, "needs_human");
  assert.match(r.reason, /no entry points/);
});

test("entry points come from config first, then package.json main and bin", () => {
  const root = repo({
    "package.json": JSON.stringify({ main: "lib/main", bin: { tool: "bin/tool.js", bad: 5 } }),
    "lib/main.ts": "",
    "bin/tool.js": "",
    "cli.js": "",
  });
  assert.deepEqual(findEntryPoints(root, {}), ["lib/main.ts", "bin/tool.js"]);
  assert.deepEqual(findEntryPoints(root, { entryPoints: ["./cli.js", "missing.js"] }), ["cli.js"]);
  const binString = repo({ "package.json": JSON.stringify({ bin: "cli.js" }), "cli.js": "" });
  assert.deepEqual(findEntryPoints(binString, {}), ["cli.js"]);
  assert.deepEqual(findEntryPoints(repo({ "package.json": "{not json" }), {}), []);
  assert.deepEqual(findEntryPoints(repo({}), {}), []);
});

test("import parsing covers import, re-export, require and dynamic import, and ignores comments", () => {
  const src = [
    "import a from './a';",
    "import './side-effect';",
    "export { b } from \"./b\";",
    "const c = require('./c');",
    "const d = await import('./d');",
    "import fs from 'node:fs';",
    "// import x from './commented';",
    "/* require('./block') */",
    "const s = 'import y from \"./in-string\"';",
  ].join("\n");
  const found = relativeImports(src);
  for (const spec of ["./a", "./side-effect", "./b", "./c", "./d"]) assert.ok(found.includes(spec), spec);
  assert.ok(!found.includes("./commented") && !found.includes("./block"));
});

test("resolution handles extensions, index files, .js->.ts and refuses paths outside the repo", () => {
  const root = repo({ "src/a.ts": "", "src/dir/index.js": "", "src/b.tsx": "" });
  assert.equal(resolveImport(root, "src/x.ts", "./a.js"), "src/a.ts");
  assert.equal(resolveImport(root, "src/x.ts", "./a"), "src/a.ts");
  assert.equal(resolveImport(root, "src/x.ts", "./dir"), "src/dir/index.js");
  assert.equal(resolveImport(root, "src/x.ts", "./b"), "src/b.tsx");
  assert.equal(resolveImport(root, "src/x.ts", "./nope"), null);
  assert.equal(resolveImport(root, "x.ts", "../outside"), null);
});

test("the import walk survives cycles and reports chains", () => {
  const root = repo({ "a.js": "import './b.js';", "b.js": "import './a.js'; import './c.js';", "c.js": "" });
  const graph = walkImports(root, ["a.js", "a.js"]);
  assert.deepEqual(importChain(graph, "c.js"), ["a.js", "b.js", "c.js"]);
  assert.equal(importChain(graph, "d.js"), null);
});

test("stripSource keeps line structure and blanks strings only when asked", () => {
  const src = "a = '{'; // }\nb = `x\n}` /* { */ + \"q\\\"\";";
  const kept = stripSource(src, false);
  const blank = stripSource(src, true);
  assert.equal(kept.split("\n").length, src.split("\n").length);
  assert.ok(kept.includes("'{'") && !kept.includes("// }"));
  assert.ok(!blank.includes("{") && !blank.includes("}"));
  assert.equal(stripSource("x = 'unterminated\ny", true).split("\n").length, 2);
  assert.equal(stripSource("/* open", false), "  " + "     ");
});

test("enclosingFunction finds the innermost function around the lines", () => {
  const src = ["function outer() {", "  function inner() {", "    run();", "  }", "}", "top();"].join("\n");
  assert.deepEqual(enclosingFunction(src, 3, 3), { name: "inner", exported: false, startLine: 2, endLine: 4 });
  assert.equal(enclosingFunction(src, 6, 6), null);
  assert.equal(enclosingFunction("function broken() {\n  x();\n", 2, 2), null);
});

test("runValidator wraps each verdict as a valid ResultRecord for the handoff", () => {
  const root = repo(APP);
  const times = [new Date("2026-12-18T14:00:00.000Z"), new Date("2026-12-18T14:00:00.040Z")];
  const ctx = (step: string) => {
    const queue = [...times];
    return { runId: "run-1", step, now: () => queue.shift() as Date };
  };
  const ok = parseResultRecord(runValidator(root, finding("src/routes/run.js", 3), ctx("2 of 6")));
  assert.equal(ok.agent, "validator");
  assert.equal(ok.outcome, "ok");
  assert.equal(ok.next_status, "fixing");
  assert.equal(ok.duration_ms, 40);
  assert.equal(ok.ts, "2026-12-18T14:00:00.040Z");

  const skip = runValidator(root, finding("test/a.test.js", 1), ctx("2 of 6"));
  assert.equal(skip.outcome, "skip");
  assert.equal(skip.next_status, "skipped");
  assert.equal(skip.reason, "low_risk_skip(test-only code)");

  const human = runValidator(root, finding("src/lib/unused.js", 1), ctx("2 of 6"));
  assert.equal(human.outcome, "needs_human");
  assert.equal(human.next_status, "needs_human");

  const live = runValidator(root, finding("src/routes/run.js", 3), { runId: "run-1", step: "2 of 6" });
  assert.ok(live.duration_ms >= 0);
});

test("runValidator turns an unexpected error into needs_human instead of crashing the loop", () => {
  const root = repo({
    "package.json": JSON.stringify({ main: "a.js" }),
    "a.js": "import './b.js';\n",
    "b.js": "export const b = 1;\n",
  });
  chmodSync(join(root, "a.js"), 0o000);
  try {
    const broken = runValidator(root, finding("b.js", 1), { runId: "run-1", step: "2 of 6" });
    assert.equal(broken.verdict, "needs_human");
    assert.match(broken.reason, /^validator error: .*EACCES/);
    assert.equal(broken.outcome, "needs_human");
  } finally {
    chmodSync(join(root, "a.js"), 0o644);
  }
});
