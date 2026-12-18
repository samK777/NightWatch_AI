#!/usr/bin/env node
// STAND-IN FIXER, NOT TIRION. Used only for the D3 and D5 evidence (scripts/e2e.ts --fixer standin-*).
// It takes Tirion's place as the Fixer's binary, edits the target worktree named by --cd in a fixed,
// scripted way and prints a result-json object shaped like Tirion's, with zero tokens and cost.
//
//   --standin=break-test  changes the greeting text in src/routes/greet.js, which breaks a real test
//   --standin=edit-test   fixes src/routes/greet.js AND weakens test/greet.test.js (the guard must reject)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const mode = (args.find((a) => a.startsWith("--standin=")) ?? "").slice("--standin=".length);
const cdAt = args.indexOf("--cd");
const dir = cdAt >= 0 ? args[cdAt + 1] : process.cwd();

function edit(rel, from, to) {
  const path = join(dir, rel);
  const src = readFileSync(path, "utf8");
  if (!src.includes(from)) throw new Error(`stand-in: text not found in ${rel}`);
  writeFileSync(path, src.replace(from, to));
}

function result(status, exitCode, text) {
  process.stdout.write(
    JSON.stringify({
      outcome: { status },
      exit_code: exitCode,
      final_text: text,
      session_id: null,
      usage: { turn: { input_tokens: 0, output_tokens: 0, estimated_usd_micros: 0 } },
    }) + "\n",
  );
  process.exitCode = exitCode;
}

// Drain the task on stdin, as Tirion would read it.
process.stdin.resume();
process.stdin.on("data", () => undefined);
process.stdin.on("end", () => {
  try {
    if (mode === "break-test") {
      edit("src/routes/greet.js", '"echo Hello "', '"echo Hi "');
      result("completed", 0, "STAND-IN (not Tirion): changed the greeting text in src/routes/greet.js");
    } else if (mode === "edit-test") {
      edit(
        "src/routes/greet.js",
        'import { exec } from "node:child_process";',
        'import { execFile } from "node:child_process";',
      );
      edit("src/routes/greet.js", 'exec("echo Hello " + name, (err, stdout) => {', 'execFile("echo", ["Hello", name], (err, stdout) => {');
      edit("test/greet.test.js", 'assert.deepEqual(await res.json(), { message: "Hello Ada" });', "assert.ok(await res.json());");
      result("completed", 0, "STAND-IN (not Tirion): used execFile in src/routes/greet.js and loosened test/greet.test.js");
    } else {
      result("failed", 1, `STAND-IN (not Tirion): unknown mode ${mode}`);
    }
  } catch (err) {
    result("failed", 1, String(err instanceof Error ? err.message : err));
  }
});
