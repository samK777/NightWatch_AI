#!/usr/bin/env node
/**
 * The whole night shift behind one command (`npm run night-shift -- ...`):
 *   findings (a JSON file, or live from SonarCloud via the Hunter) -> src/ingest.ts (FindingRecords)
 *   -> Omega coordinator (src/omega.ts): Validation & Remediation -> Auditor (SonarQube re-analysis)
 *   -> PR step (draft PR or local proposal, never a merge) -> Morning Report after every finding and at the end.
 *
 *   npm run night-shift -- --findings findings.json            one pass over a file
 *   npm run night-shift -- --from-sonar <projectKey>           one pass over the live SonarCloud queue
 *   npm run night-shift -- --from-sonar <key> --loop [--poll-interval-ms 600000] [--max-hours 6]
 *        [--heartbeat .night-shift/heartbeat.json] [--run-id ID]   continuous, unattended
 *   npm run night-shift -- --from-sonar <key> --hunt-only      fetch, save and print the live queue only
 *   ... --dry-run                                              convert + check settings, run and write nothing
 *
 * Settings, flags and environment variables: docs/night-shift.md. Secrets are never printed: only whitelisted
 * settings are shown and every printed line goes through redact(). SIGTERM / SIGINT: logs, writes the Morning
 * Report and exits 0; the next start resumes every finding from its saved state.
 * Exit codes: 0 finished (or stopped by a signal), 1 a finding failed or the report was not written, 2 bad usage,
 * input or settings (nothing was run).
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { describeConfig, loadAuditConfig, loadDotEnv } from "../src/audit/config.ts";
import { checkSonarAccess } from "../src/audit/preflight.ts";
import { writeReport, type MorningReport } from "../src/audit/reporter.ts";
import { readFileSync as readReportFile } from "node:fs";
import type { FindingRecord } from "../src/contracts.ts";
import { copyReportToDesktop } from "../src/desktop.ts";
import type { HuntResult } from "../src/hunter.ts";
import { assertUsableHunt, DEFAULT_SONAR_HOST, formatHunt, hunt, isProjectKey, writeQueue } from "../src/hunter.ts";
import { ingestRecords, readFindingsFile } from "../src/ingest.ts";
import { DEFAULT_HEARTBEAT_FILE, DEFAULT_POLL_INTERVAL_MS, Heartbeat, runLoop } from "../src/loop.ts";
import type { NightShiftReport } from "../src/nightshift.ts";
import {
  NIGHT_SHIFT_CLI_OPTIONS,
  capFindings,
  exitCodeFor,
  formatReport,
  printableSettings,
  resolveNightShiftConfig,
  runNightShiftRecords,
  sanitizeLogText,
  withDeliverables,
  writeSummary,
} from "../src/nightshift.ts";
import type { OmegaOptions } from "../src/omega.ts";
import { runOmega } from "../src/omega.ts";
import { DEFAULT_STATE_DIR, resolveTirion, resolveAllowedDir } from "../src/paths.ts";
import { oneLine, redact } from "../src/runlog.ts";

const USAGE =
  "usage: npm run night-shift -- (--findings <file.json> | --from-sonar <projectKey>) [--loop] [--poll-interval-ms N] [--max-hours H] [--heartbeat FILE] [--run-id ID] [--hunt-only] [--dry-run] [--max-findings N] [--allow-blocked-audit] (see docs/night-shift.md)";
const FIXERS = ["tirion", "standin-break-test", "standin-edit-test"] as const;
/** How long a stop signal waits for the finding in flight before the report is written and the process exits. */
const SHUTDOWN_GRACE_MS = 20_000;

class UsageError extends Error {}

/** Every line this script prints goes through here: control characters neutralised, secrets known to the environment removed. */
const say = (line: string): void => console.log(sanitizeLogText(redact(oneLine(line), process.env)));
const warn = (line: string): void => console.error(sanitizeLogText(redact(oneLine(line), process.env)));

function positiveNumber(name: string, raw: string | undefined, fallback: number | undefined, integer: boolean): number | undefined {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isSafeInteger(n))) throw new UsageError(`--${name} must be a positive ${integer ? "integer" : "number"}`);
  return n;
}

function hunterSettings(env: NodeJS.ProcessEnv): { hostUrl: string; token: string | null; organization: string | null } {
  try {
    const cfg = loadAuditConfig(env);
    return { hostUrl: cfg.sonar.hostUrl, token: cfg.sonar.token, organization: cfg.sonar.organization };
  } catch {
    return { hostUrl: DEFAULT_SONAR_HOST, token: env.SONAR_TOKEN?.trim() || null, organization: null };
  }
}

async function liveQueue(projectKey: string, env: NodeJS.ProcessEnv): Promise<HuntResult> {
  const s = hunterSettings(env);
  return hunt({ projectKey, ...s, log: (l) => warn(`hunter: ${l}`) });
}

function defaultStateDir(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  return resolveAllowedDir(flag?.trim() || env.NIGHTWATCH_STATE_DIR?.trim() || DEFAULT_STATE_DIR);
}

function printReport(report: NightShiftReport, runsDir: string): void {
  for (const line of formatReport(report, process.env).split("\n")) say(line);
  say(`# summary written to ${writeSummary(report, runsDir, process.env)}`);
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({ options: NIGHT_SHIFT_CLI_OPTIONS, allowPositionals: true });
  if (values.help) {
    say(USAGE);
    return 0;
  }

  // .env fills only variables that are unset; its values are never printed, only how many were loaded.
  const dotenv = values.dotenv ?? ".env";
  const loaded = loadDotEnv(dotenv);
  say(`# ${Number(loaded.length)} variable(s) loaded from ${dotenv}`);

  const findingsPath = values.findings ?? positionals[0];
  const projectKey = findingsPath ? values["from-sonar"] : (values["from-sonar"] ?? process.env.SONAR_PROJECT_KEY?.trim());
  if (findingsPath && values["from-sonar"]) throw new UsageError("use --findings or --from-sonar, not both");
  if (!findingsPath && !projectKey) throw new UsageError("--findings <file> or --from-sonar <projectKey> (or SONAR_PROJECT_KEY) is required");
  if (projectKey !== undefined && !isProjectKey(projectKey)) throw new UsageError("--from-sonar: not a SonarCloud project key");
  // Never compare a live queue with a different project's baseline, even in dry-run mode.
  if (projectKey) {
    const baseline = process.env.SONAR_PROJECT_KEY?.trim();
    if (baseline && baseline !== projectKey) throw new UsageError("--from-sonar must match SONAR_PROJECT_KEY");
    process.env.SONAR_PROJECT_KEY = projectKey;
  }
  const source = findingsPath ?? `sonar:${projectKey}`;

  if (values["hunt-only"]) {
    if (!projectKey) throw new UsageError("--hunt-only needs --from-sonar <projectKey>");
    const result = await liveQueue(projectKey, process.env);
    assertUsableHunt(result);
    const path = writeQueue(defaultStateDir(values.state, process.env), result);
    for (const line of formatHunt(result)) say(line);
    say(`# queue saved to ${path}`);
    return 0;
  }

  const { options: checked, problems, warnings, settings } = resolveNightShiftConfig(values, process.env);
  for (const line of printableSettings(settings, process.env)) say(`# ${line}`);
  for (const w of warnings) warn(`warning: ${w}`);
  // Which Sonar and PR mode this run will use (names and modes only, never a token value).
  if (checked) say(`# ${describeConfig(checked.audit.config)}`);
  // Check credentials before dispatch. Only a real scan can confirm project analysis rights.
  if (checked) {
    const access = await checkSonarAccess(checked.audit.config.sonar);
    if (access.note) warn(`warning: ${access.note}`);
    if (access.problem && values["allow-blocked-audit"]) warn(`warning: ${access.problem}; --allow-blocked-audit: every audit will be blocked (needs_human), no PR step`);
    else if (access.problem) problems.push(access.problem);
  }

  if (values["dry-run"]) {
    let records: unknown[];
    if (projectKey) {
      const result = await liveQueue(projectKey, process.env);
      assertUsableHunt(result);
      for (const line of formatHunt(result)) say(line);
      records = result.queue;
    } else {
      records = readFindingsFile(findingsPath as string);
    }
    const ingest = ingestRecords(records);
    say(`# dry run: ${Number(ingest.total)} record(s), ${Number(ingest.findings.length)} would be queued, ${Number(ingest.rejected.length)} rejected`);
    for (const r of ingest.rejected) say(`  rejected #${r.index}${r.key ? ` (${r.key})` : ""}: ${r.reason}`);
    for (const k of ingest.rewrittenKeys) say(`  key rewritten #${k.index}: ${JSON.stringify(k.from)} -> ${k.to}`);
    for (const f of ingest.findings) say(`  queue ${f.key}  ${f.type} ${f.severity}  ${f.rule}  ${f.file}:${f.line_range.start}-${f.line_range.end}`);
    for (const p of problems) say(`# would not run yet: ${p}`);
    return 0;
  }
  if (!checked || problems.length > 0) {
    for (const p of problems) warn(`error: ${p}`);
    warn("nothing was run");
    return 2;
  }

  // --- the full flow: fixer choice, PR step and Morning Report on top of the checked settings ---
  const fixerChoice = values.fixer ?? "tirion";
  if (!(FIXERS as readonly string[]).includes(fixerChoice)) throw new UsageError(`--fixer must be one of: ${FIXERS.join(", ")}`);
  // Under the supervisor or launchd PATH is fixed (SAFE_PATH): a Tirion that cannot be found would fail every
  // finding at once ("no result-json" -> needs_human). Refuse to start instead.
  if (fixerChoice === "tirion") {
    const wanted = checked.remediation?.fixer?.tirionBin ?? "tirion";
    const found = resolveTirion(wanted, process.env);
    if (!found) {
      warn(`error: Tirion "${wanted}" not trusted or unavailable; set NIGHTWATCH_TIRION_BIN to its absolute path`);
      warn("nothing was run");
      return 2;
    }
    if (checked.remediation?.fixer) checked.remediation.fixer.tirionBin = found;
    say(`# tirion: ${found}`);
  }
  const pollIntervalMs = positiveNumber("poll-interval-ms", values["poll-interval-ms"], DEFAULT_POLL_INTERVAL_MS, true) as number;
  const maxHours = positiveNumber("max-hours", values["max-hours"], undefined, false);
  const maxFindings = positiveNumber("max-findings", values["max-findings"], undefined, true);
  const runId = checked.runId ?? `night-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}`;
  const auditConfig = checked.audit.config;
  const base: OmegaOptions = {
    ...checked,
    runId,
    remediation: {
      ...checked.remediation,
      ...(fixerChoice === "tirion" || !checked.remediation?.fixer
        ? {}
        : {
            fixer: {
              ...checked.remediation.fixer,
              tirionBin: resolve(import.meta.dirname, "standin-fixer.mjs"),
              tirionArgs: [`--standin=${fixerChoice.slice("standin-".length)}`],
            },
          }),
    },
  };
  const opts = withDeliverables(base, values.out ?? auditConfig.reportsDir);
  const runsDir = opts.runsDir ?? "runs";
  const reportsDir = opts.report?.reportsDir as string;

  const heartbeat = new Heartbeat({
    path: values.heartbeat ?? process.env.NW_HEARTBEAT_FILE?.trim() ?? DEFAULT_HEARTBEAT_FILE,
    runId,
    runsDir,
    env: process.env,
  });
  const announceReport = async (markdownPath: string, report?: MorningReport): Promise<void> => {
    say(`Morning Report: ${markdownPath}`);
    const copy = copyReportToDesktop(markdownPath, runId);
    if ("path" in copy) say(`Desktop copy: ${copy.path}`);
    else warn(`Desktop copy skipped: ${copy.skipped}`);
    try {
      const { writePdf } = await import("../src/audit/report-pdf.ts");
      const data = report ?? JSON.parse(readReportFile(markdownPath.slice(0, -3) + ".json", "utf8"));
      const pdf = await writePdf(data, opts.stateDir, runsDir, markdownPath);
      say(`Morning Report PDF: ${pdf}`);
      const desktop = copyReportToDesktop(pdf, runId);
      if ("path" in desktop) say(`Desktop PDF: ${desktop.path}`);
      else warn(`Desktop PDF skipped: ${desktop.skipped}`);
    } catch (err) {
      warn(`PDF unavailable; Markdown and JSON retained: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const finalReport = async (): Promise<void> => {
    const r = writeReport({ stateDir: opts.stateDir, runsDir, runId, reportsDir, root: process.cwd(), env: process.env });
    await announceReport(r.markdownPath, r.report);
  };

  // SIGTERM / SIGINT: stop polling; give the finding in flight a short grace period, then write the report and exit 0.
  const stop = new AbortController();
  const onSignal = (sig: NodeJS.Signals): void => {
    if (stop.signal.aborted) return;
    say(`# ${sig}: stopping; the next start resumes from the saved state`);
    stop.abort();
    setTimeout(async () => {
      try {
        await finalReport();
      } catch (err) {
        warn(`Morning Report not written: ${err instanceof Error ? err.message : String(err)}`);
      }
      heartbeat.stop(`exit on ${sig}`);
      process.exit(0);
    }, SHUTDOWN_GRACE_MS).unref();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  say(`# night shift ${runId}: source ${source}; fixer ${fixerChoice}${fixerChoice === "tirion" ? "" : " (STAND-IN, not Tirion)"}${values.loop ? `; loop every ${pollIntervalMs} ms${maxHours ? `, at most ${maxHours} h` : ""}` : ""}`);
  say(`# heartbeat: ${heartbeat.path}`);
  heartbeat.start();

  const poll = async (): Promise<FindingRecord[]> => {
    if (!projectKey) return ingestRecords(readFindingsFile(findingsPath as string)).findings;
    const result = await liveQueue(projectKey, process.env);
    assertUsableHunt(result);
    const path = writeQueue(opts.stateDir, result);
    say(`# hunter: ${Number(result.queue.length)} queued (${Number(result.fetched.vulnerabilities)} vulnerabilities, ${Number(result.fetched.hotspots)} hotspots${result.complete ? "" : ", INCOMPLETE"}); saved to ${path}`);
    return result.queue;
  };

  try {
    if (values.loop) {
      const result = await runLoop({
        runId,
        stateDir: opts.stateDir,
        runsDir,
        pollIntervalMs,
        deadlineMs: positiveNumber("NW_DEADLINE_MS", process.env.NW_DEADLINE_MS, undefined, true),
        ...(maxHours === undefined ? {} : { maxHours }),
        poll,
        work: async (eligible, shouldStop) => {
          const findings = capFindings(eligible, maxFindings);
          if (findings.length < eligible.length) say(`# --max-findings ${maxFindings}: working on ${findings.length} of ${eligible.length} eligible finding(s) this poll`);
          const sum = await runOmega(findings, { ...opts, shouldStop });
          for (const o of sum.outcomes) say(`${o.finding_id}: ${o.disposition}${o.status ? ` (${o.status})` : ""}${o.error ? ` - ${o.error}` : ""}`);
          if (sum.report) say(sum.report.headline);
          return sum;
        },
        finalReport,
        signal: stop.signal,
        env: process.env,
        say: (l) => say(`# ${l}`),
      });
      say(`# loop ended (${result.stopped_by}): ${result.polls} poll(s), ${result.errors} error(s)`);
      return 0;
    }

    const all = await poll();
    if (stop.signal.aborted) {
      await finalReport();
      return 0;
    }
    const records = capFindings(all, maxFindings);
    if (records.length < all.length) say(`# --max-findings ${maxFindings}: working on the first ${records.length} of ${all.length} queued record(s)`);
    const report = await runNightShiftRecords(records, source, { ...opts, shouldStop: () => stop.signal.aborted });
    printReport(report, runsDir);
    if (report.omega.report) {
      say(report.omega.report.headline);
      await announceReport(report.omega.report.markdown_path);
    } else {
      warn(`Morning Report not written: ${report.omega.report_error ?? "unknown error"}`);
      return stop.signal.aborted ? 0 : 1;
    }
    return stop.signal.aborted ? 0 : exitCodeFor(report);
  } finally {
    heartbeat.stop("run finished");
  }
}

main().then(
  (code) => {
    process.exitCode = code;
    // Signal handlers and timers must not keep a finished run alive.
    process.removeAllListeners("SIGTERM");
    process.removeAllListeners("SIGINT");
  },
  (err: unknown) => {
    warn(`error: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof UsageError) warn(USAGE);
    process.exitCode = 2;
  },
);
