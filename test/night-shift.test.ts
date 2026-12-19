// The full night-shift flow in the coordinator: Auditor pass -> PR step -> Morning Report after every finding.
// Stand-ins only: no Docker, Tirion, SonarQube, GitHub or network.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuditConfig } from "../src/audit/config.ts";
import type { PrInput, PrOptions, PrOutcome } from "../src/audit/pr.ts";
import { prRecordPath } from "../src/audit/pr.ts";
import type { WriteReportOptions } from "../src/audit/reporter.ts";
import { writeReport } from "../src/audit/reporter.ts";
import type { OmegaOptions } from "../src/omega.ts";
import { runOmega } from "../src/omega.ts";
import { readFindingState } from "../src/remediation.ts";
import type { Behaviour } from "./fixtures/omega-standins.ts";
import { commitFor, finding, standIns } from "./fixtures/omega-standins.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "nw-nightshift-"));
  dirs.push(d);
  return d;
}

/** No GitHub token or repo: the real PR step writes local proposals, never touches the network. */
function config(root: string) {
  return loadAuditConfig({
    SONAR_TOKEN: "sqa_nightshift_token_1",
    SONAR_ORGANIZATION: "o",
    SONAR_PROJECT_KEY: "p",
    NIGHTWATCH_PROPOSALS_DIR: join(root, "proposals"),
  });
}

interface PrCall {
  key: string;
  verdict: string;
  branch: string | null;
}

function setup(b: Behaviour = {}, prImpl?: (input: PrInput, opts: PrOptions) => Promise<PrOutcome>) {
  const root = tmp();
  const stateDir = join(root, "state");
  const runsDir = join(root, "runs");
  const reportsDir = join(root, "reports");
  const s = standIns(b);
  const cfg = config(root);
  const prCalls: PrCall[] = [];
  const headlines: string[] = [];
  const opts: OmegaOptions = {
    stateDir,
    runsDir,
    runId: "night-1",
    env: {},
    remediation: { deps: s.remediation },
    audit: { repoDir: root, config: cfg, deps: s.audit },
    // The real runPr, with git stand-in that reports the branch tip the Auditor passed.
    pr: { config: cfg, deps: { git: () => commitFor(1), now: () => new Date("2026-12-19T03:30:00Z") } },
    report: { reportsDir, root },
    deps: {
      ...(prImpl
        ? {
            pr: (input: PrInput, o: PrOptions) => {
              prCalls.push({ key: input.finding.key, verdict: input.decision.verdict, branch: input.decision.branch });
              return prImpl(input, o);
            },
          }
        : {}),
      report: (o: WriteReportOptions) => {
        const out = writeReport(o);
        headlines.push(readFileSync(out.markdownPath, "utf8").split("\n")[0] ?? "");
        return out;
      },
    },
  };
  return { root, stateDir, reportsDir, s, opts, prCalls, headlines };
}

const keys = (...ks: string[]) => ks.map(finding);

test("an Auditor pass goes to the PR step; its result is saved in the finding state and the report", async () => {
  const { opts, stateDir, reportsDir, root } = setup();
  const sum = await runOmega(keys("A"), opts);
  const a = sum.outcomes[0];
  assert.equal(a?.disposition, "pr_opened");
  assert.equal(a?.pr?.delivery, "proposed");
  assert.equal(a?.error, null);
  const st = readFindingState(stateDir, "A");
  assert.equal(st?.status, "pr_opened");
  assert.equal(st?.branch, "fix/A");
  assert.ok(existsSync(prRecordPath(stateDir, "A")), "the PR record is saved");
  assert.ok(a?.pr?.proposal_path?.startsWith(join(root, "proposals")), "a local proposal, not a GitHub call");
  const md = readFileSync(join(reportsDir, "night-1.md"), "utf8");
  assert.equal(md.split("\n")[0], "Closed 1 of 1 findings. 0 need you.");
  assert.equal(sum.report?.headline, "Closed 1 of 1 findings. 0 need you.");
  assert.equal(sum.counts.pr_opened, 1);
});

test("audit pass -> PR step called with the pass; audit reject -> no PR step", async () => {
  const fakePr = async (input: PrInput): Promise<PrOutcome> => {
    throw new Error(`unexpected PR call for ${input.finding.key}`);
  };
  // R is rejected by SonarQube on both attempts (needs_human); P passes.
  const { opts, prCalls } = setup({ sonar: (k) => (k === "R" ? "still_there" : "pass") }, (input, o) =>
    input.finding.key === "P" ? import("../src/audit/pr.ts").then((m) => m.runPr(input, o)) : fakePr(input),
  );
  const sum = await runOmega(keys("R", "P"), opts);
  assert.deepEqual(prCalls, [{ key: "P", verdict: "pass", branch: "fix/P" }]);
  assert.equal(sum.outcomes.find((o) => o.finding_id === "R")?.disposition, "needs_human");
  assert.equal(sum.outcomes.find((o) => o.finding_id === "R")?.pr, null);
  assert.equal(sum.outcomes.find((o) => o.finding_id === "P")?.disposition, "pr_opened");
});

test("a throwing PR step is logged, the finding stays auditing with the error saved, and the loop goes on", async () => {
  const { opts, stateDir, prCalls, root } = setup({}, async (input, o) => {
    if (input.finding.key === "X") throw new Error("github exploded");
    const { runPr } = await import("../src/audit/pr.ts");
    return runPr(input, o);
  });
  const sum = await runOmega(keys("X", "Y"), opts);
  assert.deepEqual(prCalls.map((c) => c.key), ["X", "Y"]);
  const x = sum.outcomes.find((o) => o.finding_id === "X");
  assert.equal(x?.disposition, "ready_for_pr");
  assert.equal(x?.status, "auditing");
  assert.equal(x?.error, "pr step error: github exploded");
  assert.equal(readFindingState(stateDir, "X")?.status, "auditing");
  assert.equal(readFindingState(stateDir, "X")?.last_error, "pr step error: github exploded");
  assert.equal(sum.outcomes.find((o) => o.finding_id === "Y")?.disposition, "pr_opened");
  const log = readFileSync(join(root, "runs", "night-1.jsonl"), "utf8");
  assert.match(log, /"action":"pr error"/);
  assert.equal(sum.report?.headline, "Closed 1 of 2 findings. 0 need you.");
});

test("the report is rewritten after every finding and at the end, line 1 always 'Closed X of Y findings. Z need you.'", async () => {
  const { opts, headlines } = setup({ validate: (k) => (k === "H" ? "needs_human" : "confirmed") });
  const sum = await runOmega(keys("A", "H", "B"), opts);
  assert.deepEqual(headlines, [
    "Closed 1 of 1 findings. 0 need you.",
    "Closed 1 of 2 findings. 1 need you.",
    "Closed 2 of 3 findings. 1 need you.",
    "Closed 2 of 3 findings. 1 need you.", // the final rewrite
  ]);
  assert.equal(sum.report?.headline, "Closed 2 of 3 findings. 1 need you.");
  assert.equal(sum.report_error, null);
});

test("a failing report step is logged and never stops the loop", async () => {
  const { opts, root } = setup();
  let calls = 0;
  const sum = await runOmega(keys("A", "B"), {
    ...opts,
    deps: {
      ...opts.deps,
      report: () => {
        calls++;
        throw new Error("disk full");
      },
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(sum.outcomes.map((o) => o.disposition), ["pr_opened", "pr_opened"]);
  assert.equal(sum.report, null);
  assert.equal(sum.report_error, "disk full");
  assert.match(readFileSync(join(root, "runs", "night-1.jsonl"), "utf8"), /Morning Report not written: disk full/);
});

test("a rerun does not deliver a PR twice: pr_opened is terminal", async () => {
  const { opts } = setup({}, async (input, o) => (await import("../src/audit/pr.ts")).runPr(input, o));
  await runOmega(keys("A"), opts);
  const again = setup({}, async () => {
    throw new Error("must not be called");
  });
  const sum = await runOmega(keys("A"), { ...again.opts, stateDir: opts.stateDir, runsDir: opts.runsDir, report: opts.report });
  assert.deepEqual(sum.outcomes[0]?.routes, ["terminal"]);
  assert.equal(sum.outcomes[0]?.disposition, "pr_opened");
  assert.deepEqual(again.prCalls, []);
});

test("without the pr and report options the coordinator stops at ready_for_pr and writes no report", async () => {
  const { opts, reportsDir } = setup();
  const { pr: _pr, report: _report, ...rest } = opts;
  const sum = await runOmega(keys("A"), rest);
  assert.equal(sum.outcomes[0]?.disposition, "ready_for_pr");
  assert.equal(sum.report, null);
  assert.equal(existsSync(reportsDir), false);
});
