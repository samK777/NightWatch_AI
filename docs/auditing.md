# Auditing & Deliverables (owner: Avichal)

This stage starts where the Remediation workflow (`src/remediation.ts`) ends: a `RemediationHandoff` with
`status: "auditing"`. It covers the Security & Quality Auditor, SonarQube re-analysis and quality gate,
proposed GitHub PRs and the Morning Security Report. Code lives in `src/audit/`, tests in `test/audit/`.
It reads the shared contracts and the handoff and changes neither.

## Setup

1. `cp .env.example .env` and fill in the keys. `.env` is gitignored.
   - `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`: needed for live re-analysis.
   - `GITHUB_TOKEN`, `GITHUB_REPO`: optional. `GITHUB_REPO` is the repository being scanned, never
     NightWatch_AI. Without both, each PR is written to `NIGHTWATCH_PROPOSALS_DIR` for a human to submit.
2. Scanner: `npm install -g @sonar/scan` (the command is `sonar-scanner-npm`).

Variables already set in the shell win over `.env`.

## Step 1 (foundation)

| File | Purpose |
|---|---|
| `src/audit/config.ts` | Reads the settings above; reports what is missing for live Sonar (`missingForLiveSonar`) and the PR mode (`prMode`: `draft_pr` or `local_proposal`). |
| `src/audit/handoff.ts` | `parseHandoff` validates the Remediation output; `checkReadyForAudit` accepts only status `auditing` on `fix/<id>` with a commit SHA, regression `PASS`, guard rails clean and a last step that ended `ok`. |
| `src/audit/types.ts` | `AuditInput`, `SonarIssue`, `SonarEvidence`, `AuditDecision`, `PrProposal`; agent names `auditor(sonarqube)`, `pr`, `reporter`. |
| `src/audit/http.ts` | JSON client with an injected `fetch`; Bearer tokens, timeouts, tokens removed from errors. |
| `test/audit/fake-http.ts` | Scripted `fetch` stand-in so tests never reach SonarQube or GitHub. |

Run: `node --test "test/audit/*.test.ts"` and `npm run typecheck`.
