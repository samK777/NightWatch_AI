import type { FindingRecord } from "../contracts.ts";
import { readSavedCheckpoint } from "../remediation.ts";
import type { RunLogEntry } from "../runlog.ts";
import type { FindingReport } from "./reporter.ts";

// Explanations describe risks, not proof that someone exploited them.
const rules: Record<string, [string, string, string]> = {
  "jssecurity:S2076": ["Unsafe system command", "Text supplied by a user could make the server run unintended commands.", "Check that the feature works without sending user text to a command shell."],
  "jssecurity:S2083": ["Access to unintended files", "A user could read files outside the intended folder.", "Check that only approved files can be read and normal document requests still work."],
  "jssecurity:S5146": ["Unsafe redirect", "A trusted link could send visitors to an unrelated or deceptive site.", "Allow only approved destinations. Test normal links and confirm outside destinations are refused."],
  "jssecurity:S3649": ["Unsafe database query", "User input could change which records the database reads or modifies.", "Keep user values separate from database instructions. Test normal searches and access limits."],
  "docker:S6471": ["Excessive permissions", "The app may have administrator rights inside its container, increasing the damage a fault could cause.", "Run the app as a limited user. Check that it starts and can access the files it needs."],
  "docker:S6505": ["Automatic install scripts", "Software packages may run their own commands during installation.", "Disable unnecessary install scripts. Rebuild and test that required packages still work."],
  "docker:S6470": ["Too many files copied", "The package used to run the app could include private files by mistake.", "Copy only required files. Check the finished package for private files and test the app."],
};

function explainStop(reason: string, f: FindingReport): string {
  if (f.audit?.sonar?.original_still_present) return "The security scan still found the original problem. Passing app tests alone cannot prove the security issue is gone.";
  if (/supports JS\/TS files only/i.test(reason)) return "This version could only check JavaScript and TypeScript. It stopped before trying a fix.";
  if (/pr not delivered/i.test(reason)) return "The change could not be sent for review. Check the saved branch and repository permissions.";
  if (/sandbox error/i.test(reason)) return "The test environment failed. Repair it before judging the change.";
  if (/regression|branch failed/i.test(reason)) return "The change did not pass the comparison with the original app. Review the test results before retrying.";
  if (/guard rail/i.test(reason)) return "The proposed edit went beyond the allowed changes. Review its scope before trying again.";
  if (f.audit?.verdict === "reject") return "The security checks rejected the change. Review the failed checks before retrying.";
  if (f.status === "skipped") return "NightWatch set this aside. Check whether it applies before closing it.";
  if (f.status !== "needs_human") return "Work stopped before a final decision. Check the last step and resume if needed.";
  return reason ? `A person must investigate: ${reason}` : "No reason was recorded. Ask the project owner to inspect the run log.";
}

function plainChange(text: string): string {
  if (/direct file reading and newline counting/i.test(text)) return "The app now reads the file and counts lines directly instead of running a system command.";
  if (/direct string formatting/i.test(text)) return "The app now builds the message directly instead of running a system command.";
  if (/matching regular files in the docs directory/i.test(text)) return "The app now reads only matching files in the documents folder.";
  return text.replace(/^.*?patched [^:]+: /, "").replaceAll("`", "");
}

export function describeFinding(f: FindingReport, runId: string, stateDir: string, entries: RunLogEntry[]) {
  const saved = readSavedCheckpoint(stateDir, f.finding_id);
  const input = (saved?.checkpoint.state as { input?: { run_id: string; finding: FindingRecord } } | undefined)?.input;
  const item = input?.run_id === runId && input.finding?.key === f.finding_id ? input.finding : null;
  const rule = f.rule ?? item?.rule ?? "Unknown rule";
  const file = f.file ?? item?.file ?? "File not recorded";
  const location = item?.line_range?.start ? `${file}:${item.line_range.start}` : file;
  const [name, risk, action] = Object.hasOwn(rules, rule) ? rules[rule] : ["Security finding", item?.message || f.title || "The record does not describe the risk.", "Ask the file owner to check the flagged code and repeat the relevant tests and security scan."];
  const log = entries.filter(e => e.run_id === runId && e.finding_id === f.finding_id && typeof e.result === "string");
  const step = (id: string) => log.filter(e => e.action === `handoff ${id}`).map(e => e.result.replace(/^\w+ -> \w+: /, ""));
  const tests = step("test");
  const change = step("fix").at(-1);
  const reason = f.last_error || f.audit?.reasons.join("; ") || step("validate").find(s => /supports JS\/TS files only/i.test(s)) || "";
  const review = f.status === "pr_opened";
  const outcome = review ? (change ? plainChange(change) : "A change was prepared. Inspect the proposal for details.") : explainStop(reason, f);
  const checks = tests.map(t => t.replace(/^PASS \| BASE (\d+) passed, BRANCH (\d+) passed$/, "$1 tests passed before the change and $2 after."));
  return { f, rule, location, severity: f.severity ?? item?.severity ?? "Not rated", name, risk, action, reason, outcome, checks, review, change, tests };
}
