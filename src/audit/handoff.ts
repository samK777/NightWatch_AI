/**
 * Reading the Remediation workflow's output (src/remediation.ts `RemediationHandoff`) at the Auditor's
 * boundary. `parseHandoff` checks the shape; `checkReadyForAudit` checks that the fix actually got through
 * every earlier step, from the structured fields rather than a summary string.
 */
import type { FindingStatus, ResultRecord } from "../contracts.ts";
import { ContractError, FINDING_STATUSES, fixBranchName, parseResultRecord } from "../contracts.ts";
import type { GuardReport, RegressionReport, RemediationHandoff } from "../remediation.ts";

type Obj = Record<string, unknown>;

function asObject(value: unknown, field: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ContractError(field, "must be an object");
  }
  return value as Obj;
}

function nonEmpty(o: Obj, field: string, label = field): string {
  const v = o[field];
  if (typeof v !== "string" || v.trim() === "") throw new ContractError(label, "must be a non-empty string");
  return v;
}

function nullableStr(o: Obj, field: string): string | null {
  if (o[field] === null) return null;
  return nonEmpty(o, field);
}

function strings(o: Obj, field: string, label: string): string[] {
  const v = o[field];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new ContractError(label, "must be an array of strings");
  }
  return [...(v as string[])];
}

function parseRegression(value: unknown): RegressionReport | null {
  if (value === null) return null;
  const o = asObject(value, "regression");
  if (o.verdict !== "PASS" && o.verdict !== "FAIL") throw new ContractError("regression.verdict", "must be PASS or FAIL");
  return {
    verdict: o.verdict,
    reasons: strings(o, "reasons", "regression.reasons"),
    summary: nonEmpty(o, "summary", "regression.summary"),
  };
}

function parseGuard(value: unknown): GuardReport | null {
  if (value === null) return null;
  const o = asObject(value, "guard");
  if (typeof o.ok !== "boolean") throw new ContractError("guard.ok", "must be a boolean");
  return { ok: o.ok, violations: strings(o, "violations", "guard.violations") };
}

/** Validates a handoff (e.g. read back from a checkpoint); throws ContractError naming the bad field. */
export function parseHandoff(value: unknown): RemediationHandoff {
  const o = asObject(value, "handoff");
  const status = o.status;
  if (typeof status !== "string" || !(FINDING_STATUSES as readonly string[]).includes(status)) {
    throw new ContractError("status", `must be one of ${FINDING_STATUSES.join(", ")}`);
  }
  if (!Array.isArray(o.results)) throw new ContractError("results", "must be an array");
  const results: ResultRecord[] = o.results.map((r, i) => {
    try {
      return parseResultRecord(r);
    } catch (e) {
      if (e instanceof ContractError) throw new ContractError(`results[${i}].${e.field}`, e.message.slice(e.field.length + 2));
      throw e;
    }
  });
  return {
    finding_id: nonEmpty(o, "finding_id"),
    status: status as FindingStatus,
    branch: nullableStr(o, "branch"),
    commit: nullableStr(o, "commit"),
    regression: parseRegression(o.regression),
    guard: parseGuard(o.guard),
    results,
  };
}

export interface Readiness {
  ready: boolean;
  /** Why the handoff cannot be audited; empty when ready. */
  reasons: string[];
}

const COMMIT_SHA = /^[0-9a-f]{7,40}$/i;

/** True only when validation, fix, regression and guard rails all passed for this exact commit. */
export function checkReadyForAudit(h: RemediationHandoff): Readiness {
  const reasons: string[] = [];
  if (h.status !== "auditing") reasons.push(`status is '${h.status}', not 'auditing'`);

  let expected: string | null = null;
  try {
    expected = fixBranchName(h.finding_id);
  } catch (e) {
    reasons.push(e instanceof Error ? e.message : String(e));
  }
  if (h.branch === null) reasons.push("no fix branch");
  else if (expected !== null && h.branch !== expected) reasons.push(`branch '${h.branch}' is not '${expected}'`);

  if (h.commit === null) reasons.push("no fix commit");
  else if (!COMMIT_SHA.test(h.commit)) reasons.push(`commit '${h.commit}' is not a git SHA`);

  if (h.regression === null) reasons.push("no regression report");
  else if (h.regression.verdict !== "PASS") {
    reasons.push(`regression ${h.regression.verdict}: ${h.regression.reasons[0] ?? h.regression.summary}`);
  }

  if (h.guard === null) reasons.push("no guard-rail report");
  else if (!h.guard.ok || h.guard.violations.length > 0) {
    reasons.push(`guard rails rejected the diff: ${h.guard.violations.join("; ") || "not ok"}`);
  }

  const last = h.results.at(-1);
  if (!last) reasons.push("no step results");
  else {
    if (last.finding_id !== h.finding_id) reasons.push(`last result is for '${last.finding_id}', not '${h.finding_id}'`);
    if (last.outcome !== "ok" || last.next_status !== "auditing") {
      reasons.push(`last step (${last.agent}, ${last.step}) ended ${last.outcome} -> ${last.next_status}`);
    }
  }
  return { ready: reasons.length === 0, reasons };
}
