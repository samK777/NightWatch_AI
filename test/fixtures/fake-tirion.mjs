#!/usr/bin/env node
// Stand-in for `tirion --prompt - --format result-json` in the Fixer tests. It reads the task on
// stdin and acts out one behaviour, chosen by a leading --fake=<mode> argument.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const mode = (args.find((a) => a.startsWith("--fake=")) ?? "--fake=edit").slice("--fake=".length);
const counter = args.find((a) => a.startsWith("--counter="))?.slice("--counter=".length);
const cd = args[args.indexOf("--cd") + 1];

let task = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (task += c));
process.stdin.on("end", () => {
  const file = /^File: (\S+),/m.exec(task)?.[1];
  const result = (status, code, text, extra = {}) => {
    process.stdout.write(
      JSON.stringify({
        schema_version: 1,
        session_id: "sess_fake",
        outcome: { status },
        exit_code: code,
        final_text: text,
        usage: { turn: { input_tokens: 1200, output_tokens: 80, estimated_usd_micros: 25000 } },
        ...extra,
      }),
    );
    process.exit(code);
  };
  switch (mode) {
    case "edit":
      appendFileSync(join(cd, file), "// fixed\n");
      return result("completed", 0, "Replaced exec with execFile.");
    case "env":
      writeFileSync(join(cd, file), `${process.env.NW_PARENT_SECRET ?? "no secret"} user=${process.env.USER ? "set" : "unset"}`);
      return result("completed", 0, "wrote env");
    case "noop":
      return result("completed", 0, "I changed nothing.\nThe input is already validated upstream.");
    case "fail":
      return result("failed", 1, "", { error: { message: "provider error: rate limited" } });
    case "transient": {
      const n = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
      writeFileSync(counter, String(n + 1));
      if (n < 1) return result("failed", 75, "", { error: "provider connection lost" });
      appendFileSync(join(cd, file), "// fixed after retry\n");
      return result("completed", 0, "Fixed after a retry.");
    }
    case "always-transient":
      return result("failed", 75, "", { error: "provider connection lost" });
    case "garbage":
      process.stdout.write("not json at all");
      return process.exit(0);
    case "hang":
      setTimeout(() => process.exit(0), 600_000);
      return undefined;
    default:
      return result("failed", 2, "", { error: `unknown fake mode ${mode}` });
  }
});
