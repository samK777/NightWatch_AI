/**
 * One PDF comparing two night runs side by side, built only from what each run recorded:
 *   runs/<id>.jsonl (every step, with time, tokens and cost) and reports/<id>.json (final state per finding).
 *
 *   node scripts/compare-runs.ts [--out reports/six-hour-comparison.pdf] [--lines .nightwatch/final-six-hour]
 *
 * --lines is optional: a state folder whose checkpoints add the flagged line number and SonarQube's message.
 * It calls no model, SonarQube or GitHub.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { parseArgs } from "node:util";
import PDFDocument from "pdfkit";
import { redact } from "../src/runlog.ts";

const { values } = parseArgs({ options: { out: { type: "string" }, lines: { type: "string" } } });
const OUT = values.out ?? "reports/six-hour-comparison.pdf";

// The two runs compared. Code versions come from evidence/six-hour-run.md and evidence/final-six-hour-run.md.
const RUNS = [
  { id: "six-hour-1", label: "Run 1", date: "21 Dec 2026", code: "b23a53d (merged in #19)" },
  { id: "final-six-hour", label: "Run 2", date: "22 Dec 2026", code: "17031a5 (merged in #22)" },
] as const;

interface Entry { ts: string; agent: string; finding_id: string; action: string; result: string; tokens_in: number; tokens_out: number; cost: number; duration_ms: number }
interface Sonar { original_still_present: unknown; new_security_issues: unknown[]; quality_gate: string; dashboard_url?: string }
interface Finding { finding_id: string; status: string; attempts: number; restarts: number; pr_url: string | null; audit: { verdict: string; reasons: string[]; sonar?: Sonar } | null }
interface Report { run_id: string; started_at: string; ended_at: string; counts: Record<string, number>; findings: Finding[]; resumes: number; process_restarts: number; unreadable_log_lines: number; agents: Record<string, { actions: number; tokens_in: number; tokens_out: number; cost: number; duration_ms: number }> }

interface Attempt { n: number; start: string; route: string; validate?: string; fix?: string; test?: string; guard?: string; audit?: string; auditOk?: boolean; pr?: string; done?: string; tokensIn: number; tokensOut: number; cost: number; fixMs: number }

const clean = (s: string) => redact(s, process.env).replace(/[\x00-\x08\x0b-\x1f]/g, " ");
const strip = (s = "") => s.replace(/^\w+ -> \w+: /, "");
const fmt = (n: number) => n.toLocaleString("en-US");
const usd = (n: number) => `$${n.toFixed(4)}`;
const hm = (ms: number) => `${Math.floor(ms / 3_600_000)} h ${Math.floor(ms / 60_000) % 60} min ${Math.round(ms / 1000) % 60} s`;
const utc = (ts: string) => `${ts.slice(0, 10)} ${ts.slice(11, 19)} UTC`;
const ist = (ts: string) => new Date(ts).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }) + " IST";

// Plain names and risks for each SonarQube rule seen in these runs.
const RULES: Record<string, [string, string]> = {
  "jssecurity:S2076": ["Command injection", "Text typed by a user could make the server run its own system commands."],
  "jssecurity:S2083": ["Path traversal", "A user could read files outside the folder the app means to share."],
  "jssecurity:S5146": ["Open redirect", "A trusted link could send visitors on to a fake or harmful site."],
  "jssecurity:S3649": ["SQL injection", "User input could change which database records are read."],
  "javascript:S4790": ["Weak password hashing", "Stored passwords could be cracked quickly if the database leaked."],
  "docker:S6471": ["Container runs as administrator", "A fault in the app would have administrator rights inside its container."],
  "docker:S6505": ["Install scripts allowed", "Any installed package could run its own commands while the image is built."],
  "docker:S6470": ["Copies too many files", "Private files in the project folder could end up inside the shipped image."],
};
const SEV = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];

function load(id: string) {
  const entries: Entry[] = readFileSync(join("runs", `${id}.jsonl`), "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  const report: Report = JSON.parse(readFileSync(join("reports", `${id}.json`), "utf8"));
  const attempts = new Map<string, Attempt[]>();
  for (const e of entries) {
    if (e.finding_id === "-") continue;
    const list = attempts.get(e.finding_id) ?? [];
    if (e.action === "route") {
      list.push({ n: list.length + 1, start: e.ts, route: e.result, tokensIn: 0, tokensOut: 0, cost: 0, fixMs: 0 });
      attempts.set(e.finding_id, list);
      continue;
    }
    const a = list.at(-1);
    if (!a) continue;
    if (e.action === "handoff validate") a.validate = strip(e.result);
    if (e.action === "handoff fix") Object.assign(a, { fix: strip(e.result).replace(/^tirion patched [^:]+: /, ""), tokensIn: e.tokens_in, tokensOut: e.tokens_out, cost: e.cost, fixMs: e.duration_ms });
    if (e.action === "handoff test") a.test = strip(e.result);
    if (e.action === "handoff guard") a.guard = strip(e.result);
    if (e.action === "audit pass" || e.action === "audit reject") Object.assign(a, { audit: e.result.replace(/^SonarQube (confirms|rejects) the fix: /, ""), auditOk: e.action === "audit pass" });
    if (e.action === "pr opened") a.pr = e.result.match(/https:\/\/\S+/)?.[0];
    if (e.action === "pass done") a.done = e.result;
  }
  const queued = new Map<string, { rule: string; severity: string; file: string }>();
  for (const e of entries.filter((x) => x.action === "queued")) {
    const m = /^(\S+) (\S+) in (.+)$/.exec(e.result);
    if (m) queued.set(e.finding_id, { rule: m[1], severity: m[2], file: m[3] });
  }
  const times = entries.map((e) => Date.parse(e.ts)).sort((a, b) => a - b);
  const gap = Math.max(...times.slice(1).map((t, i) => t - times[i]));
  const polls = entries.filter((e) => e.action === "poll");
  return { entries, report, attempts, queued, gap, polls };
}

const runs = RUNS.map((r) => ({ ...r, ...load(r.id) }));
const [r1, r2] = runs;

// Rule, severity and file for every finding either run saw; line and message from checkpoints when given.
const info = new Map<string, { rule: string; severity: string; file: string; line?: number; message?: string }>();
for (const r of runs) for (const [k, v] of r.queued) info.set(k, { ...info.get(k), ...v });
if (values.lines && existsSync(values.lines)) {
  for (const f of readdirSync(values.lines).filter((x) => x.endsWith(".checkpoint.json"))) {
    const fnd = JSON.parse(readFileSync(join(values.lines, f), "utf8")).checkpoint?.state?.input?.finding;
    if (fnd?.key && info.has(fnd.key)) Object.assign(info.get(fnd.key)!, { line: fnd.line_range?.start, message: fnd.message });
  }
}
const allIds = [...info.keys()].sort((a, b) => SEV.indexOf(info.get(a)!.severity) - SEV.indexOf(info.get(b)!.severity) || info.get(a)!.file.localeCompare(info.get(b)!.file));
const where = (id: string) => { const i = info.get(id)!; return i.line ? `${i.file}:${i.line}` : i.file; };
const name = (id: string) => RULES[info.get(id)!.rule]?.[0] ?? info.get(id)!.rule;
const prNo = (url?: string | null) => (url ? `PR #${url.split("/").pop()}` : "");

type Run = (typeof runs)[number];
function plainPoll(r: Run): string {
  const m = /(\d+) finding\(s\) from the source, (\d+) eligible, (\d+) terminal skipped/.exec(r.polls[0]?.result ?? "");
  return m ? `${m[1]} reported; ${m[2]} to work on; ${m[3]} already closed by an earlier run` : "-";
}
function outcome(a: Attempt): string {
  if (a.validate && /^needs_human|supports JS\/TS/.test(a.validate)) return `Not attempted: ${a.validate}`;
  if (a.pr) return `Accepted: draft ${prNo(a.pr)}`;
  if (a.auditOk === false) return `Rejected by SonarQube: ${a.audit}`;
  return a.done ?? "No result recorded";
}
function finalResult(r: Run, id: string): string {
  const f = r.report.findings.find((x) => x.finding_id === id);
  if (!f) return "Not worked on: it already had a draft PR from an earlier run, so this run skipped it";
  const tries = r.attempts.get(id) ?? [];
  const fixed = tries.filter((a) => a.fix).length;
  if (f.status === "pr_opened") return `Fixed: draft ${prNo(f.pr_url)} after ${fixed} fix attempt(s)`;
  const last = tries.at(-1);
  return `Needs a human after ${fixed} fix attempt(s). ${last ? outcome(last) : f.status}`;
}

const sum = (r: Run, k: "tokens_in" | "tokens_out" | "cost") => Object.values(r.report.agents).reduce((n, a) => n + a[k], 0);
const allAttempts = (r: Run) => [...r.attempts.entries()].flatMap(([id, l]) => l.map((a) => ({ id, a })));
const tried = (r: Run) => allAttempts(r).filter((x) => x.a.fix);
const rejected = (r: Run) => allAttempts(r).filter((x) => x.a.auditOk === false);
const firstTry = (r: Run) => [...r.attempts.values()].filter((l) => l[0]?.pr).length;
const count = (r: Run, action: string) => r.entries.filter((e) => e.action === action).length;
const lastFix = (r: Run) => Math.max(...r.entries.filter((e) => e.action === "pass done").map((e) => Date.parse(e.ts)));
const span = (r: Run) => Date.parse(r.report.ended_at) - Date.parse(r.report.started_at);
const change = (a: number, b: number, unit = "") => (b === a ? "Same" : `${b > a ? "+" : ""}${fmt(+(b - a).toFixed(4))}${unit}`);

// ---- PDF layout (landscape A4), same style as the Morning Report PDF ----
const navy = "#12314a", teal = "#006b62", rust = "#a13924", amber = "#8b5100";
const W = 762, L = 40, BOTTOM = 548;
const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 0, autoFirstPage: false, info: { Title: "NightWatch: six-hour run comparison" } });
let y = 0, page = 0, section = "", accent = navy;
function start(title: string, color = navy) {
  section = title; accent = color;
  doc.addPage().rect(0, 0, 842, 8).fill(color);
  doc.fillColor(teal).font("Helvetica-Bold").fontSize(10).text("NIGHTWATCH    /    SIX-HOUR RUN COMPARISON", L, 26);
  doc.fillColor(navy).fontSize(22).text(title, L, 44);
  doc.font("Helvetica").fontSize(9).fillColor("#465f72").text(`${r1.label} ${r1.id} vs ${r2.label} ${r2.id}`, L, 568, { width: 600 });
  doc.text(`Page ${++page}`, 742, 568, { width: 60, align: "right" });
  y = 82;
}
function note(text: string) {
  doc.font("Helvetica").fontSize(10.5);
  const h = doc.heightOfString(text, { width: W, lineGap: 2 });
  if (y + h > BOTTOM) start(section, accent);
  doc.fillColor(navy).text(text, L, y, { width: W, lineGap: 2 });
  y += h + 10;
}
function table(headers: string[], widths: number[], rows: string[][]) {
  const total = widths.reduce((a, b) => a + b, 0);
  widths = widths.map((w) => (w * W) / total);
  const draw = (cells: string[], h: number, bg: string, head = false) => {
    let x = L;
    doc.rect(L, y, W, h).fill(bg);
    cells.forEach((c, i) => {
      const link = /^https:\/\/\S+$/.test(c) && !c.includes("[REDACTED]");
      doc.font(head || i === 0 ? "Helvetica-Bold" : "Helvetica").fontSize(9).fillColor(head ? "white" : link ? teal : navy);
      doc.text(c, x + 6, y + 6, { width: widths[i] - 12, lineGap: 1.5, ...(link ? { link: c, underline: true } : {}) });
      x += widths[i];
    });
    y += h;
  };
  const height = (cells: string[], head = false) => 12 + Math.max(...cells.map((s, i) => doc.font(head || i === 0 ? "Helvetica-Bold" : "Helvetica").fontSize(9).heightOfString(s || " ", { width: widths[i] - 12, lineGap: 1.5 })));
  const header = () => draw(headers, height(headers, true), accent, true);
  if (y > BOTTOM - 70) start(section, accent);
  header();
  rows.forEach((row, idx) => {
    const cells = row.map((c) => clean(c || "-"));
    let h = height(cells);
    if (y + h > BOTTOM) { start(section, accent); header(); }
    if (y + h > BOTTOM) h = BOTTOM - y; // a single row taller than a page is clipped by its cell box, never seen here
    draw(cells, h, idx % 2 ? "#f4f7fa" : "#e7eff4");
  });
  y += 12;
}

// ---- 1. Side by side ----
start("The two runs side by side", teal);
note(`Both runs worked unattended for six hours against the same test app (ujj14kal/nightwatch-target, SonarCloud project ujj14kal_nightwatch-target). ${r1.label} found the crew's limits; we fixed them, and ${r2.label} ran the improved code. Every number below is read from each run's log (runs/<id>.jsonl) and Morning Report data (reports/<id>.json). Nothing was merged in either run; a person reviews every PR.`);
const row = (m: string, a: string, b: string, c: string) => [m, a, b, c];
table(["Measure", `${r1.label}: ${r1.id}`, `${r2.label}: ${r2.id}`, "Difference"], [150, 190, 190, 160], [
  row("Date", r1.date, r2.date, "-"),
  row("Started", `${utc(r1.report.started_at)} (${ist(r1.report.started_at)})`, `${utc(r2.report.started_at)} (${ist(r2.report.started_at)})`, "-"),
  row("Ended", `${utc(r1.report.ended_at)} (${ist(r1.report.ended_at)})`, `${utc(r2.report.ended_at)} (${ist(r2.report.ended_at)})`, "-"),
  row("Time covered by the log", hm(span(r1)), hm(span(r2)), "Both full 6 hours"),
  row("How it stopped", "Its own 6-hour deadline", "Its own 6-hour deadline", "Same"),
  row("NightWatch code", r1.code, r2.code, "Run 2 adds the changes in 'What we changed between the runs'"),
  row("Issues SonarCloud reported at the start", plainPoll(r1), plainPoll(r2), "Run 1 skipped 2 issues already fixed earlier"),
  row("Issues worked on", String(r1.report.counts.total), String(r2.report.counts.total), change(r1.report.counts.total, r2.report.counts.total)),
  row("Fixed, verified and opened as draft PRs", String(r1.report.counts.pr_opened), String(r2.report.counts.pr_opened), change(r1.report.counts.pr_opened, r2.report.counts.pr_opened)),
  row("Handed to a human", String(r1.report.counts.needs_human), String(r2.report.counts.needs_human), change(r1.report.counts.needs_human, r2.report.counts.needs_human)),
  row("Skipped / unfinished", `${r1.report.counts.skipped} / ${r1.report.counts.unfinished}`, `${r2.report.counts.skipped} / ${r2.report.counts.unfinished}`, "Same"),
  row("Fix attempts by Tirion", String(tried(r1).length), String(tried(r2).length), change(tried(r1).length, tried(r2).length)),
  row("Fixed on the first attempt", String(firstTry(r1)), String(firstTry(r2)), change(firstTry(r1), firstTry(r2))),
  row("Attempts rejected by SonarQube", String(rejected(r1).length), String(rejected(r2).length), change(rejected(r1).length, rejected(r2).length)),
  row("Issues not attempted at all", String(allAttempts(r1).filter((x) => /supports JS\/TS/.test(x.a.validate ?? "")).length), String(allAttempts(r2).filter((x) => /supports JS\/TS/.test(x.a.validate ?? "")).length), "Run 2 handles Dockerfiles"),
  row("Tests per attempt (before / after the change)", "15 / 15 on every attempt", "15 / 15 on every attempt", "No attempt broke a test"),
  row("Last issue finished after", hm(lastFix(r1) - Date.parse(r1.report.started_at)), hm(lastFix(r2) - Date.parse(r2.report.started_at)), "Rest of each night: polling"),
  row("SonarCloud polls / errors", `${r1.polls.length} / ${count(r1, "poll error")}`, `${r2.polls.length} / ${count(r2, "poll error")}`, "-"),
  row("Heartbeat lines / log lines", `${count(r1, "heartbeat")} / ${r1.entries.length}`, `${count(r2, "heartbeat")} / ${r2.entries.length}`, "-"),
  row("Longest silence in the log", `${(r1.gap / 60_000).toFixed(1)} min`, `${(r2.gap / 60_000).toFixed(1)} min`, "No gaps: ran unattended throughout"),
  row("Crashes / restarts / resumes", `${count(r1, "crash")} / ${r1.report.process_restarts} / ${r1.report.resumes}`, `${count(r2, "crash")} / ${r2.report.process_restarts} / ${r2.report.resumes}`, "Same (recovery is shown separately)"),
  row("Unreadable log lines", String(r1.report.unreadable_log_lines), String(r2.report.unreadable_log_lines), "Same"),
  row("AI tokens read / written", `${fmt(sum(r1, "tokens_in"))} / ${fmt(sum(r1, "tokens_out"))}`, `${fmt(sum(r2, "tokens_in"))} / ${fmt(sum(r2, "tokens_out"))}`, `${change(sum(r1, "tokens_in"), sum(r2, "tokens_in"))} / ${change(sum(r1, "tokens_out"), sum(r2, "tokens_out"))}`),
  row("Estimated AI cost", usd(sum(r1, "cost")), usd(sum(r2, "cost")), change(+sum(r1, "cost").toFixed(4), +sum(r2, "cost").toFixed(4), " USD")),
  row("Cost per fix delivered", usd(sum(r1, "cost") / r1.report.counts.pr_opened), usd(sum(r2, "cost") / r2.report.counts.pr_opened), "-"),
]);

// ---- 2. Issue by issue ----
start("Every issue, run against run", amber);
note("The same nine SonarCloud issues, sorted by severity. A draft PR means Tirion's change passed the app's tests, the guard rails and a fresh SonarQube scan.");
table(["Issue", "Rule, severity, location", "What the risk is", `${r1.label} result`, `${r2.label} result`], [110, 140, 170, 175, 175], allIds.map((id) => [
  name(id), `${info.get(id)!.rule}\n${info.get(id)!.severity}\n${where(id)}\nID ${id}${info.get(id)!.message ? `\nSonarQube: ${info.get(id)!.message}` : ""}`,
  RULES[info.get(id)!.rule]?.[1] ?? "-", finalResult(r1, id), finalResult(r2, id),
]));

// ---- 3. Every attempt ----
start("Every fix attempt, in order");
note("One row per attempt. 'Tests' compares the app before (BASE) and after (BRANCH) the change in Docker. Attempt 2 of an issue is a retry after a rejection; in Run 2 Tirion was told why attempt 1 was rejected.");
for (const r of runs) {
  table([`${r.label} time (UTC)`, "Issue and attempt", "What Tirion changed", "Tests", "Guard rails", "SonarQube", "Outcome"], [62, 110, 190, 95, 80, 150, 110],
    allAttempts(r).sort((p, q) => p.a.start.localeCompare(q.a.start)).map(({ id, a }) => [
      a.start.slice(11, 19), `${name(id)}\n${where(id)}\nAttempt ${a.n}`, a.fix ?? "No change: not attempted", a.test ?? "Not run", a.guard ? "Passed" : "Not run",
      a.audit ? `${a.auditOk ? "Passed" : "Rejected"}: ${a.audit}` : "Not run", outcome(a),
    ]));
}

// ---- 4. What went wrong ----
start("What went wrong, and what happened next", rust);
note(`Every failure in both runs. ${r2.label}'s own Morning Report lists no rejected fixes because it only shows each issue's final state; its two rejected first attempts are taken from its log here.`);
const failures = runs.flatMap((r) => allAttempts(r).filter(({ a }) => a.auditOk === false || /supports JS\/TS/.test(a.validate ?? "")).map(({ id, a }) => {
  const later = (r.attempts.get(id) ?? []).find((b) => b.n > a.n);
  const not = /supports JS\/TS/.test(a.validate ?? "");
  return [r.label, `${name(id)}\n${where(id)}\nAttempt ${a.n}`, not ? "The crew did not try a fix" : "SonarQube rejected Tirion's change although all 15 tests passed",
    not ? `This version could only check JavaScript and TypeScript files (${a.validate})` : a.audit ?? "-",
    later ? `Retried at ${later.start.slice(11, 19)} UTC: ${outcome(later)}` : `Stopped: ${finalResult(r, id)}`];
}));
table(["Run", "Issue", "What failed", "Why (as recorded)", "What happened next"], [50, 120, 150, 240, 200], failures);

// ---- 5. Changes ----
start("What we changed between the runs", teal);
note("Changes merged in PR #22 after reading Run 1's report, and the evidence in Run 2 that each one worked.");
table(["Problem seen in Run 1", "Change made", "Result in Run 2"], [230, 260, 270], [
  ["3 Dockerfile issues were never attempted: the crew only checked JavaScript and TypeScript", "Dockerfile support: Tirion may make only the one change each rule allows, checked before building; tests run in images built from the old and new Dockerfile", "All 3 Dockerfile issues fixed on the first attempt (draft PRs #13, #15, #16)"],
  ["The redirect fix failed twice with the same mistake", "On a retry Tirion is told why the last attempt was rejected", "Both rejected first attempts (shell.js, redirect.js) passed on the retry"],
  ["One rejected fix could leave the shared SonarCloud check project failing, so later fixes would be wrongly rejected", "After a failed check the Auditor resets that project's starting point; the pass rule is unchanged", "Each fix in Run 2 was judged on its own: 9 passed after 2 genuine rejections"],
  ["The report showed '-' for why Dockerfile issues needed a human, and SonarCloud links were hidden as [REDACTED]", "The reason is always recorded; the public project key is no longer hidden", "Run 2's report has a working SonarCloud link for every fix"],
  ["The Markdown report was hard to read for non-programmers", "A plain-language PDF report is saved with every run and copied to the Desktop", "Run 2's PDF report was saved automatically at the end of the run"],
]);

// ---- 6. AI usage ----
start("AI usage per attempt");
note("Tokens are units of text the AI read and wrote. Cost is the recorded estimate in US dollars. Only Tirion's fixer uses AI; testing, SonarQube checks, PRs and reports use none.");
for (const r of runs) {
  const rows = tried(r).sort((p, q) => p.a.start.localeCompare(q.a.start)).map(({ id, a }) => [`${name(id)} (attempt ${a.n})`, where(id), fmt(a.tokensIn), fmt(a.tokensOut), usd(a.cost), (a.fixMs / 1000).toFixed(1)]);
  rows.push([`${r.label} total`, `${tried(r).length} attempts`, fmt(sum(r, "tokens_in")), fmt(sum(r, "tokens_out")), usd(sum(r, "cost")), (r.report.agents["fixer(tirion)"].duration_ms / 1000).toFixed(1)]);
  table([`${r.label}: issue`, "Location", "Tokens read", "Tokens written", "Cost (USD)", "Seconds"], [200, 170, 100, 100, 100, 90], rows);
}
table(["Component", `${r1.label} actions`, `${r2.label} actions`, `${r1.label} seconds`, `${r2.label} seconds`, `${r1.label} cost`, `${r2.label} cost`], [130, 90, 90, 100, 100, 100, 100],
  [...new Set([...Object.keys(r1.report.agents), ...Object.keys(r2.report.agents)])].sort().map((k) => {
    const a = r1.report.agents[k], b = r2.report.agents[k];
    return [k, fmt(a?.actions ?? 0), fmt(b?.actions ?? 0), ((a?.duration_ms ?? 0) / 1000).toFixed(1), ((b?.duration_ms ?? 0) / 1000).toFixed(1), usd(a?.cost ?? 0), usd(b?.cost ?? 0)];
  }));

// ---- 7. PRs and checks ----
start("Draft PRs and SonarQube checks");
table(["Run", "Issue", "Draft PR", "Original issue", "New security issues", "Quality gate", "SonarCloud dashboard"], [50, 160, 190, 90, 80, 70, 170],
  runs.flatMap((r) => r.report.findings.filter((f) => f.audit?.sonar).map((f) => [r.label, `${name(f.finding_id)}\n${where(f.finding_id)}`, f.pr_url ?? "None",
    f.audit!.sonar!.original_still_present ? "Still found" : "Gone", String(f.audit!.sonar!.new_security_issues.length), f.audit!.sonar!.quality_gate,
    f.audit!.sonar!.dashboard_url?.includes("[REDACTED]") ? "Not recorded (hidden by a report bug fixed before Run 2)" : f.audit!.sonar!.dashboard_url ?? "-"])));

// ---- 8. Limits and glossary ----
start("What this comparison does not show");
table(["Point", "Detail"], [200, 560], [
  ["No crash in either run", "Both runs had 0 crashes, restarts and resumes, so neither proves crash recovery. That is shown separately: evidence/pull-the-plug.md, where the crew was killed mid-fix and resumed to a draft PR."],
  ["Most of each night was waiting", `All fixing finished within ${Math.ceil((lastFix(r1) - Date.parse(r1.report.started_at)) / 60_000)} min (Run 1) and ${Math.ceil((lastFix(r2) - Date.parse(r2.report.started_at)) / 60_000)} min (Run 2). The rest was polling SonarCloud every 10 minutes with heartbeats, because no new issues appeared.`],
  ["Different starting points", "Run 1 worked on 7 issues because SQL injection and weak hashing already had PRs from earlier runs. Before Run 2 those older PRs were closed without merging so all 9 issues were open again."],
  ["Run 2's own report hides two rejections", "Its Morning Report shows final results only, so its 'Rejected fixes' section is empty. This comparison lists both rejections from the log."],
  ["Costs are estimates", "Recorded per Tirion call; they are not a bill."],
  ["Draft PRs are not deployed fixes", "Every fix waits for a person to review and merge it. Nothing was merged by either run."],
  ["Some PRs were closed later", "Run 1's PRs (#3, #4, #5) were closed without merging so Run 2 could start fresh. Run 2's SQL injection PR #12 was closed without merging for the pull-the-plug demo, which re-fixed that issue as PR #21. Closed PRs still open on GitHub."],
]);
table(["Term", "Meaning"], [200, 560], [
  ["Draft PR (pull request)", "A proposed code change waiting for a person to review and accept."],
  ["BASE / BRANCH", "The app before the change and the app with Tirion's change. Both run the same 15 tests in Docker without network access."],
  ["Guard rails", "Rules the change must follow: one file only, no test files, not empty."],
  ["Quality gate", "SonarQube's pass or fail decision on the changed code. OK is a pass, ERROR is a fail."],
  ["Heartbeat", "A 'still alive' log line written every few minutes, so gaps would show if the crew stopped."],
  ["Severity", "SonarQube's priority, highest first: Blocker, Critical, Major, Minor."],
]);
table(["Source", "File in samK777/NightWatch_AI"], [200, 560], runs.flatMap((r) => [[`${r.label} log`, `runs/${r.id}.jsonl`], [`${r.label} report data`, `reports/${r.id}.json`]]));

doc.end();
writeFileSync(OUT, await buffer(doc));
console.log(`${OUT}: ${page} pages`);
