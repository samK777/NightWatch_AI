import { writeFileSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import PDFDocument from "pdfkit";
import { redact } from "../runlog.ts";
import { confineToRoot, readRunLog, type MorningReport } from "./reporter.ts";
import { describeFinding } from "./report-guide.ts";

const navy = "#12314a", teal = "#006b62", rust = "#a13924", amber = "#8b5100";
const width = 515, left = 40, bottom = 785;
const fmt = (n: number) => n.toLocaleString("en-US");
const priority = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];

// Keep normal rows together. Very long records flow onto a new page with repeated headings.
function layout(doc: PDFKit.PDFDocument, id: string) {
  let y = 0, page = 0, section = "", accent = navy;
  function start(title: string, color = navy) {
    section = title;
    accent = color;
    doc.addPage().rect(0, 0, 596, 8).fill(color);
    doc.fillColor(teal).font("Helvetica-Bold").fontSize(10).text("NIGHTWATCH    /    MORNING SECURITY REPORT", left, 32);
    doc.fillColor(navy).fontSize(24).text(title, left, 55);
    doc.font("Helvetica").fontSize(9).fillColor("#465f72").text(`Run: ${id}`, left, 804, {width: 440, height: 14, ellipsis: true});
    doc.text(`Page ${++page}`, 495, 804, {width: 60, align: "right"});
    y = 98;
  }
  function note(text: string) {
    doc.font("Helvetica").fontSize(11);
    const h = doc.heightOfString(text, {width, lineGap: 3});
    if (y + h > bottom) start(section, accent);
    doc.font("Helvetica").fontSize(11).fillColor(navy).text(text, left, y, {width, lineGap: 3});
    y += h + 14;
  }
  function table(headers: string[], widths: number[], rows: string[][]) {
    function draw(cells: string[], h: number, bg: string, heading = false) {
      let x = left;
      doc.rect(left, y, width, h).fill(bg);
      cells.forEach((cell, i) => {
        const link = /^https:\/\/\S+$/i.test(cell) && !cell.includes("[REDACTED]") && URL.canParse(cell) && !new URL(cell).username;
        doc.font(heading || !i ? "Helvetica-Bold" : "Helvetica").fontSize(10).fillColor(heading ? "white" : link ? teal : navy);
        doc.text(cell, x + 7, y + 8, {width: widths[i] - 14, lineGap: 2, ...(link ? {link: cell, underline: true} : {})});
        x += widths[i];
      });
      y += h;
    }
    const header = () => {
      const height = Math.max(...headers.map((s, i) => doc.font("Helvetica-Bold").fontSize(10).heightOfString(s, {width: widths[i] - 14, lineGap: 2})));
      draw(headers, height + 17, accent, true);
    };
    if (y > bottom - 95) start(section, accent);
    header();
    rows.forEach((row, index) => {
      const parts = row.map((cell, i) => {
        const chunks: string[] = [];
        const font = doc.font(i ? "Helvetica" : "Helvetica-Bold").fontSize(10);
        let rest = cell;
        do {
          let size = Math.min(rest.length, 600);
          while (size > 1 && font.heightOfString(rest.slice(0, size), {width: widths[i] - 14, lineGap: 2}) > 520) size = Math.floor(size / 2);
          chunks.push(rest.slice(0, size));
          rest = rest.slice(size);
        } while (rest.length);
        return chunks;
      });
      for (let k = 0; k < Math.max(...parts.map(p => p.length)); k++) {
        const cells = parts.map(p => p[k] ?? "");
        const h = 17 + Math.max(...cells.map((s, i) => doc.font(i ? "Helvetica" : "Helvetica-Bold").fontSize(10).heightOfString(s, {width: widths[i] - 14, lineGap: 2})));
        if (y + h > bottom) {
          start(section, accent);
          header();
        }
        draw(cells, h, index % 2 ? "#f4f7fa" : "#e7eff4");
      }
    });
    y += 16;
  }
  return { start, note, table };
}

export async function writePdf(report: MorningReport, stateDir: string, runsDir: string, markdownPath: string, env = process.env): Promise<string> {
  const root = process.cwd();
  const dir = confineToRoot(root, stateDir);
  const source = confineToRoot(root, markdownPath);
  if (!source.endsWith(".md")) throw new Error("Expected a Markdown report path");
  const path = source.slice(0, -3) + ".pdf";
  const { entries } = readRunLog(confineToRoot(root, runsDir), report.run_id);
  const details = report.findings.map(f => describeFinding(f, report.run_id, dir, entries));
  const clean = (value: string) => redact(value, env).replace(/[\x00-\x08\x0b-\x1f]/g, " ");
  const { r, items } = JSON.parse(JSON.stringify({ r: report, items: details }, (_, v) => typeof v === "string" ? clean(v) : v)) as { r: MorningReport; items: typeof details };
  const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, info: { Title: `Morning security report: ${r.run_id}` } });
  const { start, note, table } = layout(doc, r.run_id);
  const c = r.counts;
  const agents = Object.entries(r.agents);
  const total = (field: "tokens_in" | "tokens_out" | "cost") => agents.reduce((n, [, a]) => n + a[field], 0);
  const elapsed = Date.parse(r.ended_at ?? "") - Date.parse(r.started_at ?? "");
  const duration = elapsed >= 0 ? `${Math.floor(elapsed / 3600000)} h ${Math.floor(elapsed / 60000) % 60} min ${Math.floor(elapsed / 1000) % 60} s` : "Unknown";
  start("Your security summary", teal);
  note(`${c.total} issues recorded. ${c.needs_human} need investigation and ${c.pr_opened} have proposed changes to review. NightWatch did not merge any changes into the main code.`);
  table(["Result", "Count", "What it means"], [143, 57, 315], [
    ["Needs a person", String(c.needs_human), "No approved fix was delivered. Start with these issues."],
    ["Ready for review", String(c.pr_opened), "Review the proposed code before accepting it. A proposal is not a deployed fix."],
    ["Skipped", String(c.skipped), "Set aside, not counted as fixed."],
    ["Unfinished", String(c.unfinished), "No final decision. Check for interrupted work."],
  ]);
  note(`Time covered by the log: ${duration}. ${r.process_restarts} process restarts and ${r.resumes} resumes recorded. ${r.unreadable_log_lines} unreadable log lines.`);
  if (r.agents["fixer(tirion)"]) note("Tirion is the AI coding assistant. It works on separate copies of the code. Automated tests check how the app behaves; a security scan checks whether the risk remains.");
  table(["AI usage", "Recorded total", "How to read it"], [114, 110, 291], [
    ["Input tokens", fmt(total("tokens_in")), "Units of text the AI read, including instructions and code."],
    ["Output tokens", fmt(total("tokens_out")), "Units of text the AI generated."],
    ["Estimated cost", `$${total("cost").toFixed(4)}`, "Recorded model cost in US dollars, not a final bill."],
  ]);
  note("A zero means no AI usage was recorded for that step. NightWatch opens pull requests and creates this report without calling an AI model.");
  note(`${r.started_at ?? "Unknown start"} to ${r.ended_at ?? "unknown end"} (UTC). This snapshot excludes later fixes.`);

  const rank = (s: string) => priority.includes(s) ? priority.indexOf(s) : priority.length;
  items.sort((a, b) => rank(a.severity) - rank(b.severity));
  const label = (i: typeof items[number]) => `${i.name}\n${i.severity}\n${i.location}`;
  const scan = (i: typeof items[number]) => {
    const s = i.f.audit?.sonar;
    if (!s) return "No security recheck recorded.";
    return `${s.original_still_present ? "Issue still detected" : "Original issue no longer detected"}; ${s.new_security_issues.length} new security issues. Quality gate: ${s.quality_gate}.`;
  };
  const investigate = items.filter(i => i.f.status === "needs_human");
  const review = items.filter(i => i.review);
  const other = items.filter(i => !i.review && i.f.status !== "needs_human");
  if (investigate.length) {
    start("Action needed", rust);
    note("Start with the highest severity. Check for a newer fix before assigning work. These issues did not have an accepted solution at the end of this run.");
    table(["Issue and location", "Risk and reason for stopping", "What to do next"], [140, 202, 173], investigate.map(i => [label(i), `${i.risk}\n${i.outcome}`, `${i.action}\nFailed attempts: ${i.f.attempts}.`]));
  }
  if (review.length) {
    start("Changes to review", amber);
    note("Open each pull request (PR) to see the edit. For a local proposal, ask the project owner to open a PR. Approve only after checking the behavior described below.");
    table(["Issue and location", "Risk and proposed change", "Reviewer checklist"], [140, 202, 173], review.map(i => [label(i), `${i.risk}\n${i.outcome}`, i.action]));
    table(["File", "Open the proposal", "Security recheck"], [132, 201, 182], review.map(i => [i.location, i.f.pr_url ?? i.f.proposal_path ?? "No link recorded", scan(i)]));
  }
  if (other.length) {
    start("Skipped or unfinished work");
    table(["Issue", "Last step", "Next action"], [153, 180, 182], other.map(i => [label(i), `${i.f.status}: ${i.outcome}`, i.action]));
  }
  if (items.length) {
    start("Test and security evidence");
    note("Tests compare the original app (BASE) with the proposed edit (BRANCH). A quality gate is the security scanner's pass or fail decision. OK means passed; ERROR means failed.");
    table(["File and rule", "App tests, in attempt order", "Security scan"], [160, 172, 183], items.map(i => [
      `${i.location}\n${i.rule}`, i.checks.join("\n") || "No test result recorded.", scan(i),
    ]));
    start("Technical record");
    note("Use these IDs to look up the original evidence. Dashboard links open the project and may reflect a later scan.");
    for (const i of items) {
      const f = i.f;
      const rows = [["Finding ID", f.finding_id], ["Status", `${f.status} | ${i.severity} | ${f.attempts} failed attempts | ${f.restarts} restarts`]];
      if (i.change) rows.push(["Last fix step", i.change]);
      if (i.reason) rows.push(["Recorded reason", i.reason]);
      if (f.branch) rows.push(["Saved branch", f.branch]);
      if (f.audit?.sonar) rows.push(["Scanned branch", f.audit.sonar.branch], ["Dashboard", f.audit.sonar.dashboard_url ?? "Not recorded"]);
      table(["Rule and file", `${i.rule}  /  ${i.location}`], [152, 363], rows);
    }
  }
  start("Activity and glossary", teal);
  note("Time is the sum of recorded work for each component. It excludes idle time and may overlap with other work. Actions are log entries, not the number of AI calls.");
  table(["Component", "Actions", "Tokens in", "Tokens out", "Cost (USD)", "Seconds"], [129, 62, 79, 83, 87, 75], agents.map(([name, a]) => [clean(name), fmt(a.actions), fmt(a.tokens_in), fmt(a.tokens_out), a.cost.toFixed(4), (a.duration_ms / 1000).toFixed(2)]));
  table(["Term", "Meaning"], [142, 373], [
    ["Severity", "Review priority, highest first: Blocker, Critical, Major, Minor, Info. It is not proof that anyone exploited an issue."],
    ["Validator", "Checks whether NightWatch can work on the flagged code."],
    ["Fixer", "Prepares a change on a separate branch, leaving the main version alone."],
    ["Sandbox", "Isolated environment for tests that check whether a change broke existing behavior."],
    ["Guard rails", "Rules that limit what the automated fixer can change."],
    ["Auditor / SonarQube", "Rechecks the proposed code for the original risk and new security issues."],
    ["PR / pull request", "A request to review and accept a change. Only a person decides whether to merge it."],
    ["System", "Coordinates the run and records progress, including time spent waiting for new work."],
  ]);
  note(`Report data generated: ${r.generated_at}. The original Markdown, JSON and run log remain separate records.`);
  doc.end();
  writeFileSync(path, await buffer(doc));
  return path;
}
