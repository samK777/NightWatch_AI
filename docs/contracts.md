# Handoff contracts (E1)

Source of truth: [`src/contracts.ts`](../src/contracts.ts). Every Omega handoff passes a
`FindingRecord` in and gets a `ResultRecord` out. Use `parseFindingRecord` / `parseResultRecord`
at each boundary; they throw `ContractError` naming the bad field.

| Type | Produced by | Consumed by |
|---|---|---|
| `FindingRecord` | Hunter (T1) | Validator, Fixer, Sandbox (Ujjwal); Auditor, PR, Reporter (Avichal) |
| `ResultRecord` | every agent | orchestrator (T1), `runs/*.jsonl`, Reporter |
| `FindingState` | orchestrator (T1), saved after every change | resume logic, Reporter |

**FindingRecord:** `key`, `rule`, `type` (`VULNERABILITY` \| `SECURITY_HOTSPOT`), `severity`
(`BLOCKER` > `CRITICAL` > `MAJOR` > `MINOR` > `INFO`), `file` (repo-relative, no `..`),
`line_range {start,end}`, `message`, optional `cwe[]`, `security_category`, `effort_min`.

**ResultRecord:** `ts` (ISO UTC), `run_id`, `finding_id`, `agent`
(`hunter` \| `validator` \| `fixer(tirion)` \| `sandbox` \| `auditor(sonarqube)` \| `pr` \| `reporter` \| `system`),
`step` (`"k of n"`), `outcome` (`ok` \| `fail` \| `skip` \| `needs_human`), `next_status`, `reason`,
optional `verdict` (`confirmed` \| `low_risk_skip` \| `needs_human`) and `evidence[]`,
`tokens_in`, `tokens_out`, `cost`, `duration_ms`. Its fields match the `runs/*.jsonl` log line.

**FindingState statuses:** `queued | validating | fixing | testing | auditing | pr_opened | discarded | needs_human | skipped`.
Terminal: `pr_opened`, `needs_human`, `skipped`. In flight (rerun on a clean branch after a restart):
`validating`, `fixing`, `testing`, `auditing`.

**Attempts:** `applyFailure` discards the branch; the 2nd failure (`MAX_ATTEMPTS = 2`) sets `needs_human`.
A `discarded` finding with attempts left is retried. Branches are `fixBranchName(id)` → `fix/<finding-id>`.
