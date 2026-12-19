/**
 * Data shapes for the Auditing & Deliverables stage. Builds on the shared contracts in `src/contracts.ts`
 * and the Remediation handoff in `src/remediation.ts`, which this stage reads and never changes.
 */
import type { AgentName, FindingRecord } from "../contracts.ts";
import type { RemediationHandoff } from "../remediation.ts";

/** Agent names this stage writes into ResultRecords and the run log (reserved in src/contracts.ts). */
export const AUDIT_AGENTS = {
  auditor: "auditor(sonarqube)",
  pr: "pr",
  reporter: "reporter",
} as const satisfies Record<string, AgentName>;

/** What the Auditor receives for one finding. */
export interface AuditInput {
  run_id: string;
  finding: FindingRecord;
  handoff: RemediationHandoff;
  /** Failed attempts on this finding so far (FindingState.attempts). */
  attempts: number;
}

export const SONAR_ISSUE_TYPES = ["VULNERABILITY", "SECURITY_HOTSPOT", "BUG", "CODE_SMELL"] as const;
export type SonarIssueType = (typeof SONAR_ISSUE_TYPES)[number];

/** One SonarQube issue or hotspot, reduced to what matching and the report need. */
export interface SonarIssue {
  key: string;
  rule: string;
  type: SonarIssueType;
  /** Repo-relative file path (the part of the Sonar component after "<projectKey>:"). */
  file: string;
  line: number | null;
  severity: string | null;
  status: string;
  message: string;
}

export const QUALITY_GATE_STATUSES = ["OK", "WARN", "ERROR", "NONE"] as const;
export type QualityGateStatus = (typeof QUALITY_GATE_STATUSES)[number];

export interface QualityGateCondition {
  metric: string;
  status: QualityGateStatus;
  actual: string | null;
  threshold: string | null;
}

/** Result of re-analysing one fix branch with SonarQube. */
export interface SonarEvidence {
  branch: string;
  commit: string;
  /** Compute Engine task of the analysis, from the scanner's report-task.txt. */
  analysis_task_id: string | null;
  /** The issue the fix targeted, if SonarQube still reports it on the branch. */
  original_still_present: SonarIssue | null;
  /** Security issues on the branch that the base branch does not have. */
  new_security_issues: SonarIssue[];
  quality_gate: QualityGateStatus;
  failed_conditions: QualityGateCondition[];
  dashboard_url: string | null;
}

/**
 * pass: SonarQube confirms the fix; it goes on to the PR step.
 * reject: the fix is wrong or unverifiable; it goes back to Omega through applyFailure (branch discarded).
 * blocked: the audit could not run for reasons outside the fix (Sonar not configured, scanner or server
 * failure); the finding goes to needs_human, keeps its branch and does not use up an attempt.
 */
export type AuditVerdict = "pass" | "reject" | "blocked";

/** The Auditor's decision for one finding. */
export interface AuditDecision {
  finding_id: string;
  verdict: AuditVerdict;
  /** Empty on pass; every reason the fix was rejected otherwise. */
  reasons: string[];
  branch: string | null;
  commit: string | null;
  regression_summary: string | null;
  sonar: SonarEvidence | null;
}

/** A proposed pull request on the scanned repository. Never merged by NightWatch. */
export interface PrProposal {
  finding_id: string;
  /** "owner/repo" of the scanned repository, or null when only a local proposal is written. */
  repo: string | null;
  head: string;
  base: string;
  title: string;
  body: string;
  labels: string[];
  draft: true;
  /** Set once a draft PR exists on GitHub; null for a local proposal. */
  url: string | null;
}
