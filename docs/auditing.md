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

## Step 2 (SonarQube re-analysis and quality gate)

`reanalyze({ repoDir, finding, branch, commit }, config)` in `src/audit/scanner.ts`:

1. Refuses unless the branch is `fix/<finding key>` and still points at the tested commit.
2. Checks that commit out into a throwaway detached worktree (removed afterwards, even on failure).
3. Runs `sonar-scanner-npm` there with `sonar.branch.name=fix/<id>` by default. With `SONAR_VERIFY_PROJECT_KEY`, the scanner instead submits the tested commit as the main branch of a separate verification project. Use a dedicated project with the same analysis settings and visibility appropriate for the source. The token goes only through the
   scanner's environment (`SONAR_TOKEN`), never the command line; `GITHUB_TOKEN` is removed.
4. Reads `report-task.txt` and polls `api/ce/task` until SonarQube has processed the analysis.
5. Compares the branch with the main branch (`api/issues/search` for open vulnerabilities,
   `api/hotspots/search` for hotspots still `TO_REVIEW`) and reads `api/qualitygates/project_status`.
6. With `SONAR_VERIFY_PROJECT_KEY` and a gate that is not `OK`, scans the commit before the fix under its own
   project version. Otherwise the rejected fix's issues stay "new" in the verify project and fail the gate for
   every later fix. The verify project's new code definition must be "Previous version". The verdict on the
   rejected fix does not change.

It returns `SonarEvidence`; `sonarFailures(evidence)` in `src/audit/sonar.ts` lists why it fails the audit
(empty when SonarQube confirms the fix):

- **Original issue still present.** Issue keys differ between branches, so matching uses rule + file. If
  main reports that rule in that file, the fix counts only if the branch reports fewer. If main never
  reported it (a hand-built finding), a branch issue within 10 lines of the flagged range counts as it.
- **New security issues.** Branch vulnerabilities or hotspots with no counterpart on main.
- **Quality gate** not `OK` (including no gate result).

Any scanner, API or timeout problem throws `SonarError` with a `kind` (`not_configured`, `scan_failed`,
`task_failed`, `timeout`, `api`). Step 3 (the Auditor) turns these into pass or reject.

## Step 3 (Security & Quality Auditor)

`runAudit({ run_id, finding, handoff, attempts }, { stateDir, repoDir, config })` in `src/audit/auditor.ts`
returns `{ decision, result, state }` for one finding:

| Verdict | When | Effect |
|---|---|---|
| `pass` | Handoff ready and SonarQube confirms the fix (issue gone, no new security issues, gate `OK`) | Status stays `auditing`; ready for the PR step |
| `reject` | Handoff not ready (`checkReadyForAudit`), SonarQube still flags it, adds an issue or fails the gate, or the branch moved after testing | `applyFailure`: branch and worktree discarded, `discarded` (Omega retries with the reason in `last_error`), `needs_human` on the 2nd failure |
| `blocked` | The audit itself could not run: Sonar not configured, scanner or analysis failure, API error or timeout after one retry | `needs_human`, branch kept, no attempt used |

Regression results come from the handoff (Docker BASE vs BRANCH already ran) and are not re-run. Each decision
is a `ResultRecord` from `auditor(sonarqube)` (step `1 of 2`) and one line in `runs/<run_id>.jsonl` and
`runs/night-shift.log`. The state goes to the same `<finding>.state.json` the Remediation workflow uses.

Crash safety: the decision is saved to `<stateDir>/<finding>.audit.json` before any effect. A rerun for the same
run and commit reuses it, so SonarQube is not asked twice and a failure is not counted twice. A new commit for
the finding (after a retry) is audited afresh.

## Step 4 (GitHub PR creation)

`runPr({ run_id, finding, handoff, decision }, { stateDir, repoDir, config })` in `src/audit/pr.ts` runs only
after an Auditor `pass` (anything else throws `PrError`). PRs go to the repository being scanned
(`GITHUB_REPO`), never to NightWatch_AI.

| Mode | When | What happens |
|---|---|---|
| `draft_pr` | `GITHUB_TOKEN` and `GITHUB_REPO` set | Pushes only `fix/<id>` (never forced, checked by `checkGitCommand`), reuses an open PR for that head or opens a **draft** PR, adds labels `nightwatch`, `security`, `severity:<level>` |
| `local_proposal` | Token or repo missing | Writes `<NIGHTWATCH_PROPOSALS_DIR>/<run>/<finding>.md` (with the `git push` / `gh pr create --draft` commands), `.body.md` and `.json` |

The PR body lists the finding (rule, CWE, file, lines) and each check: Validator reachability, Tirion's fix,
Docker BASE vs BRANCH, guard rails and SonarQube re-analysis with its dashboard link. Secrets are redacted.
Both modes end at `pr_opened` (`pr_url` is the PR URL, or null for a local proposal). NightWatch never merges.

The token reaches `git push` as an HTTP auth header through `GIT_CONFIG_*` variables, never on the command line
or in the remote URL. A refused push, a GitHub API error or a branch that moved after the audit gives
`needs_human` with the branch kept and no attempt used. A label failure is only noted.

Crash safety: the delivered PR is saved to `<stateDir>/<finding>.pr.json` before the state and log change, and a
rerun reuses it. If a crash happened before that file was written, the open-PR lookup prevents a duplicate.

Not yet checked against a live SonarCloud project: branch analysis must be available on the project's plan,
and the first scanner run downloads the scanner engine into `~/.sonar`.
