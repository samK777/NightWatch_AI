# Night-shift runner (`scripts/night-shift.ts`, `npm run night-shift`)

One runner for the whole night: findings (a JSON file, or **live from SonarCloud** through the Hunter) are converted
into `FindingRecord`s (`src/ingest.ts`) and handed to `runOmega()` (validate, Tirion fix, Docker regression, guard
rails, Auditor), then the **PR step** (a draft PR on `GITHUB_REPO`, or a local proposal without a GitHub token; never a
merge) and the **Morning Report** (`reports/<run_id>.md`, rewritten after every finding, on every poll and at the end).
The runner adds no remediation or audit logic of its own and never prints secret values.

```bash
npm run night-shift -- --findings findings.json --dry-run          # convert + check settings; runs and writes nothing
npm run night-shift -- --findings findings.json                    # one pass over a file (positional path also works)
npm run night-shift -- --from-sonar <projectKey> --hunt-only       # fetch, save and print the live queue only
npm run night-shift -- --from-sonar <projectKey>                   # one pass over the live queue
npm run night-shift -- --from-sonar <projectKey> --loop --max-hours 6   # unattended: poll, fix, heartbeat
```

`--dotenv FILE` (default `.env`) fills only variables that are unset. (Not `--env-file`: node itself consumes that
flag even after the script name.) Priority: CLI flag > environment / `.env` > default.

## Source of findings

| Flag | Variable | Meaning |
|---|---|---|
| `--findings <file>` | | A JSON **array** of records (see mapping below). Must be under the working directory or the temp folder. |
| `--from-sonar <projectKey>` | `SONAR_PROJECT_KEY` (used when neither flag is given) | Live: open `VULNERABILITY` issues and `TO_REVIEW` security hotspots of the project, all pages (`src/hunter.ts`). |
| `--hunt-only` | | With `--from-sonar`: fetch, save the queue to `<state>/sonar-queue.json`, print it, run nothing. |

The runner uses one baseline for ingestion and auditing. `--from-sonar` supplies `SONAR_PROJECT_KEY` if unset; if both are supplied they must match. `SONAR_VERIFY_PROJECT_KEY`, when used, must name a separate project dedicated to verifying fixes. Never point it at the original project.

The Hunter calls only `GET api/issues/search` (`componentKeys`, `types=VULNERABILITY`, `resolved=false`, `ps=500`,
`p`, optional `organization`) and `GET api/hotspots/search` (`projectKey`, `status=TO_REVIEW`, `ps=100`, `p`); the
documentation for each parameter is quoted in [integrations.md](integrations.md#sonarqube-cloud-web-api-the-hunter).
`SONAR_TOKEN` is sent as `Authorization: Bearer` when set; public projects need no token. `SONAR_HOST_URL`
(default `https://sonarcloud.io`) and `SONAR_ORGANIZATION` are used when set.

* Every call has a timeout (30 s). Network errors, timeouts, HTTP 429 and 5xx are retried with exponential backoff
  (1 s, 2 s, 4 s, 8 s; at most 30 s per wait, 4 retries). After the last retry the error is logged, the rest of the
  fetch goes on and the result is marked `INCOMPLETE`. Other HTTP errors (401, 404, ...) are not retried.
* A live run or dry-run refuses an `INCOMPLETE` Hunter result: partial findings are never dispatched to Omega. A complete fetch where every fetched record was rejected is also refused before dispatch.
* Zero findings is a normal result ("queue empty: nothing to fix").
* Queue order: severity (`BLOCKER`, `CRITICAL`, `MAJOR`, `MINOR`, `INFO`), then ease of fix (smallest `effort`
  first, unknown last), then file, line and key.
* The queue is saved to `<state>/sonar-queue.json` (temp file, fsync, rename) on every fetch, before any fixing.

## Settings

| Flag | Variable | Default | Meaning |
|---|---|---|---|
| `--target` | `NIGHTWATCH_TARGET_REPO` | **required** | Local git clone of the repository being fixed, under the working directory or the temp folder. Never the current directory itself. |
| `--base-ref` | `NIGHTWATCH_BASE_REF` | `origin/main` | Ref fix branches start from; fetch the clone first. |
| `--worktrees` | `NIGHTWATCH_WORKTREE_ROOT` | `.nightwatch/worktrees` | Fix worktrees; must be outside the target. |
| `--state` | `NIGHTWATCH_STATE_DIR` | `.nightwatch/state` | Omega checkpoints, finding state, audit records, `sonar-queue.json`. Keep it between runs: that is the crash recovery. |
| `--runs` | `NIGHTWATCH_RUNS_DIR` | `runs` | Run logs and `night-shift-<run_id>.summary.json`. |
| `--out` | `NIGHTWATCH_REPORTS_DIR` | `reports` | Morning Report folder (under the working directory). |
| | `NIGHTWATCH_DESKTOP_DIR` | your Desktop | When a run ends, the report is also copied here as `NightWatch Report <run_id>.pdf` and `.md` (Windows, macOS, Linux; `src/desktop.ts`). `off` disables it. Without a Desktop folder the copy is skipped with a message. |
| `--run-id` | `NW_RUN_ID` | generated `night-<time>` | The run's id: every finding, log line and the report use it. |
| `--fixer` | | `tirion` | `standin-break-test` / `standin-edit-test` swap Tirion for the scripted stand-in (demos of the regression check and guard rails only). |
| `--image` | `NIGHTWATCH_SANDBOX_IMAGE` | **required** | Docker image holding the target's dependencies. |
| `--test-command` | `NIGHTWATCH_SANDBOX_TEST_COMMAND` | `npm test` | The target's test command. |
| `--prepare-command` | `NIGHTWATCH_SANDBOX_PREPARE_COMMAND` | none | Run first in the container. |
| `--junit-path` | `NIGHTWATCH_SANDBOX_JUNIT_PATH` | none | JUnit report path, repo-relative. |
| `--sandbox-timeout-ms` | `NIGHTWATCH_SANDBOX_TIMEOUT_MS` | `300000` | |
| `--tirion-bin` | `NIGHTWATCH_TIRION_BIN` | `tirion` on PATH | The flag must match the configured absolute path or the default PATH lookup. Set custom paths in the environment, including under supervision. |
| `--timeout-ms` | `NIGHTWATCH_TIRION_TIMEOUT_MS` | `600000` | One Tirion run. |
| `--secret-env NAME` (repeatable) | `NIGHTWATCH_SECRET_ENV` (comma list) | none | Names of host variables Tirion may see (e.g. its model key). Names only. |
| `--entry-point P` (repeatable) | `NIGHTWATCH_ENTRY_POINTS` (comma list) | target's `package.json` | Entry points for the reachability check. |
| `--concurrency` | `NIGHTWATCH_CONCURRENCY` | `1` | Findings worked on at once. |

SonarCloud settings are the Auditor's (`SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, optional
`SONAR_HOST_URL`, `SONAR_SCANNER`, see `.env.example`). The runner **refuses to start** when they are incomplete or the
scanner cannot be found, because a blocked audit sends the finding to `needs_human`, which is terminal. If
`SONAR_SCANNER` is unset and `node_modules/.bin/sonar-scanner-npm` exists (`npm install` gets `@sonar/scan`), that
absolute path is used. On SonarCloud the runner also checks the token at start (`src/audit/preflight.ts`):
`GET api/authentication/validate`. Invalid credentials stop startup; a network error is only a warning.
A valid token does not prove Execute Analysis permission. Verify one authorized scan in an isolated state folder
before running the queue; never use `--allow-blocked-audit` for production. GitHub settings (`GITHUB_TOKEN`, `GITHUB_REPO`) decide draft PR vs local proposal (docs/auditing.md).

Printed settings are a fixed whitelist (paths, refs, image, concurrency, Sonar host and project), each redacted; test
commands, tokens and other variable values are never printed. Every printed line goes through `redact()`.

Exit code: `0` run finished (including `needs_human` / `skipped` findings) or stopped by SIGTERM/SIGINT, `1` a finding
hit an unexpected error (its saved state resumes on the next run) or the Morning Report could not be written, `2` bad
usage, input or settings (nothing was run).

## Continuous mode (`--loop`)

| Flag | Variable | Default | Meaning |
|---|---|---|---|
| `--loop` | | off | Keep going: poll, work, sleep, repeat. |
| `--poll-interval-ms` | | `600000` (10 min) | Time between polls. |
| `--max-hours` | | none (until a signal) | Stop after this many hours, write the report, exit 0. |
| `--heartbeat <file>` | `NW_HEARTBEAT_FILE` | `.night-shift/heartbeat.json` | Heartbeat file (folder under the working directory or the temp folder). |
| `--max-findings N` | | none | Work on at most N findings per pass: single pass, the first N records of the queue; `--loop`, the first N eligible (non-terminal) findings of each poll. Caps model spend. |
| `--allow-blocked-audit` | | off | Start even when the SonarCloud settings or the scanner are missing. Every audit then ends `blocked` and the finding goes to `needs_human` (terminal). The PR step is never reached. A warning is printed at start. Use it only for supervised drills (kill, hang, soak) with a throwaway `--state`, never for a real night. Every other setting is still checked. |

* **Never exits on an empty queue.** Each poll re-fetches SonarCloud (or re-reads the file), skips findings whose
  saved state is terminal (`pr_opened`, `needs_human`, `skipped`, or `discarded` with no attempts left) and gives the
  rest to `runOmega`, which runs new ones, resumes in-flight ones and retries `discarded` ones with attempts left
  (`MAX_ATTEMPTS = 2`). runOmega rewrites the Morning Report after every finding and at the end of every poll.
* **Errors stay local.** A poll or work step that throws is logged (`poll error`) and the loop goes on to the next
  poll; a finding that throws is recorded by runOmega and the others continue.
* **Heartbeat.** Every 30 s (never more than 60 s) the heartbeat file gets `{"ts", "pid", "run_id"}` (temp file,
  fsync, rename), and at least every 5 minutes a `heartbeat` line (agent `system`) is appended to `runs/<run_id>.jsonl`.
  The heartbeat runs in single-pass mode too. A synchronous child call longer than the interval (rare: git calls)
  delays a beat.
* **Supervisor contract.** A supervisor sets `NW_RUN_ID` and `NW_HEARTBEAT_FILE`, watches the file, and restarts
  the runner after a crash. On restart every in-flight finding goes through `resumeRemediation`: terminal findings
  are skipped, the step that was running reruns on a clean branch, and the run log says
  `picked up again from step k of n`.
* **SIGTERM / SIGINT.** Polling stops at once. The finding in flight gets up to 20 s to finish; then the Morning
  Report is written, a last heartbeat is logged and the process exits 0. An interrupted finding resumes on the next
  start.

## Input and mapping (`src/ingest.ts`)

Each record may be a `FindingRecord`, the reduced `SonarIssue` from `src/audit/sonar.ts`, or a raw SonarQube Web API
issue/hotspot (`component`, `textRange`, `ruleKey`, ...), which is what the Hunter fetches.

* **Type:** only `VULNERABILITY` and `SECURITY_HOTSPOT`. Without `type`, a record is a hotspot only if it has
  `vulnerabilityProbability` or `securityCategory`. Everything else is rejected.
* **Severity:** `BLOCKER`, `CRITICAL`, `MAJOR`, `MINOR`, `INFO` as they are. Hotspots have no severity; their review
  priority (`vulnerabilityProbability`, or `severity` on a hotspot) maps `HIGH` -> `CRITICAL`, `MEDIUM` -> `MAJOR`,
  `LOW` -> `MINOR` (the issue severities documented for `api/issues/search`). Nothing else is mapped (Sonar's impact
  levels, missing or unknown values are rejected).
* **Status:** if present it must be `OPEN`, `CONFIRMED`, `REOPENED` or `TO_REVIEW`; other statuses are rejected as not open.
* **Lines:** `textRange.startLine/endLine`, else `line` for both. No line number: rejected.
* **File:** `file`, else `component` after the first `:`. Absolute, `..`, backslash, drive-letter, `./`, `//` and `.git`
  paths are rejected, never cleaned up.
* **Key:** a safe id (`[A-Za-z0-9._-]`, no `..`) is kept exactly. Any other key becomes `<cleaned>-<8 hex of sha256(original)>`:
  stable across restarts, collision-free, and listed in the summary as "key rewritten".
* `effort` such as `30min`, `2h` or `2h1min` becomes `effort_min`; other forms (e.g. `3d`, whose length is a server
  setting) are left out with a note. `securityCategory` becomes `security_category`; `cwe` is kept when the record
  has a list.

Rejected records never reach Omega; Omega itself still reports duplicates and invalid findings. The printed summary and
`runs/night-shift-<run_id>.summary.json` list accepted and rejected records, rewritten keys, each finding's disposition,
status, routes, reason, and the Omega counts. Secrets are redacted from both.

## Restarting

State lives in `NIGHTWATCH_STATE_DIR`. Running the same command again after a crash resumes unfinished findings from
their checkpoints, retries `discarded` ones (at most 2 attempts), and leaves `pr_opened`, `needs_human` and `skipped`
alone (see `docs/omega.md`). `.nightwatch/` and `.night-shift/` are git-ignored.

## Not in this runner

The supervisor/watchdog process itself, Mac startup and sleep prevention.
