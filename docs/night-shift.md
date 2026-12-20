# Night-shift runner (`scripts/night-shift.ts`)

Reads a **findings JSON file**, converts SonarQube/SonarCloud records into `FindingRecord`s, and hands them to
`runOmega()` (validate, Tirion fix, Docker regression, guard rails, Auditor). It adds no remediation or audit logic.
It never commits, pushes or opens a PR, and never prints secret values.

```bash
node scripts/night-shift.ts --findings findings.json --dry-run     # convert + check settings; runs and writes nothing
node scripts/night-shift.ts --findings findings.json               # the real run (positional path also works)
```

`--dotenv FILE` (default `.env`) fills only variables that are unset. (Not `--env-file`: node itself consumes that
flag even after the script name.) Priority: CLI flag > environment / `.env` > default.

## Settings

| Flag | Variable | Default | Meaning |
|---|---|---|---|
| `--target` | `NIGHTWATCH_TARGET_REPO` | **required** | Local git clone of the repository being fixed. Never assumed to be the current directory. |
| `--base-ref` | `NIGHTWATCH_BASE_REF` | `origin/main` | Ref fix branches start from; fetch the clone first. |
| `--worktrees` | `NIGHTWATCH_WORKTREE_ROOT` | `.nightwatch/worktrees` | Fix worktrees; must be outside the target. |
| `--state` | `NIGHTWATCH_STATE_DIR` | `.nightwatch/state` | Omega checkpoints, finding state, audit records. Keep it between runs: that is the crash recovery. |
| `--runs` | `NIGHTWATCH_RUNS_DIR` | `runs` | Run logs and `night-shift-<run_id>.summary.json`. |
| `--run-id` | | generated | Run id for new findings; a resumed finding keeps the id saved in its checkpoint. |
| `--image` | `NIGHTWATCH_SANDBOX_IMAGE` | **required** | Docker image holding the target's dependencies. |
| `--test-command` | `NIGHTWATCH_SANDBOX_TEST_COMMAND` | `npm test` | The target's test command. |
| `--prepare-command` | `NIGHTWATCH_SANDBOX_PREPARE_COMMAND` | none | Run first in the container. |
| `--junit-path` | `NIGHTWATCH_SANDBOX_JUNIT_PATH` | none | JUnit report path, repo-relative. |
| `--sandbox-timeout-ms` | `NIGHTWATCH_SANDBOX_TIMEOUT_MS` | `300000` | |
| `--tirion-bin` | `NIGHTWATCH_TIRION_BIN` | `tirion` on PATH | |
| `--timeout-ms` | `NIGHTWATCH_TIRION_TIMEOUT_MS` | `600000` | One Tirion run. |
| `--secret-env NAME` (repeatable) | `NIGHTWATCH_SECRET_ENV` (comma list) | none | Names of host variables Tirion may see (e.g. its model key). Names only. |
| `--entry-point P` (repeatable) | `NIGHTWATCH_ENTRY_POINTS` (comma list) | target's `package.json` | Entry points for the reachability check. |
| `--concurrency` | `NIGHTWATCH_CONCURRENCY` | `1` | Findings worked on at once. |

SonarCloud settings are the Auditor's (`SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, optional
`SONAR_HOST_URL`, `SONAR_SCANNER`, see `.env.example`). The runner **refuses to start** when they are incomplete or the
scanner cannot be found, because a blocked audit sends the finding to `needs_human`, which is terminal. If
`SONAR_SCANNER` is unset and `node_modules/.bin/sonar-scanner-npm` exists (`npm install` gets `@sonar/scan`), that
absolute path is used.

Exit code: `0` run finished (including `needs_human` / `skipped` findings), `1` a finding hit an unexpected error
(its saved state resumes on the next run), `2` bad usage, input or settings (nothing was run).

## Input and mapping (`src/ingest.ts`)

The file must be a JSON **array**. Each record may be a `FindingRecord`, the reduced `SonarIssue` from
`src/audit/sonar.ts`, or a raw SonarQube Web API issue/hotspot (`component`, `textRange`, `ruleKey`, ...).

* **Type:** only `VULNERABILITY` and `SECURITY_HOTSPOT`. Without `type`, a record is a hotspot only if it has
  `vulnerabilityProbability` or `securityCategory`. Everything else is rejected.
* **Severity:** `BLOCKER`, `CRITICAL`, `MAJOR`, `MINOR`, `INFO` as they are. Hotspot review priority
  (`vulnerabilityProbability`, or `severity` on a hotspot): `HIGH` -> `CRITICAL`, `MEDIUM` -> `MAJOR`, `LOW` -> `MINOR`.
  Nothing else is mapped (Sonar's impact levels, missing or unknown values are rejected).
* **Status:** if present it must be `OPEN`, `CONFIRMED`, `REOPENED` or `TO_REVIEW`; other statuses are rejected as not open.
* **Lines:** `textRange.startLine/endLine`, else `line` for both. No line number: rejected.
* **File:** `file`, else `component` after the first `:`. Absolute, `..`, backslash, drive-letter, `./`, `//` and `.git`
  paths are rejected, never cleaned up.
* **Key:** a safe id (`[A-Za-z0-9._-]`, no `..`) is kept exactly. Any other key becomes `<cleaned>-<8 hex of sha256(original)>`:
  stable across restarts, collision-free, and listed in the summary as "key rewritten".
* `effort` such as `30min` / `2h` becomes `effort_min`; other forms are left out with a note.

Rejected records never reach Omega; Omega itself still reports duplicates and invalid findings. The printed summary and
`runs/night-shift-<run_id>.summary.json` list accepted and rejected records, rewritten keys, each finding's disposition,
status, routes, reason, and the Omega counts. Secrets are redacted from both.

## Restarting

State lives in `NIGHTWATCH_STATE_DIR`. Running the same command again after a crash resumes unfinished findings from
their checkpoints, retries `discarded` ones (at most 2 attempts), and leaves `pr_opened`, `needs_human` and `skipped`
alone (see `docs/omega.md`). `.nightwatch/` is git-ignored.

## Not in this runner yet

Live SonarCloud fetching (it will produce the same record list), the supervisor/watchdog, Mac startup and sleep
prevention, PR creation and the morning report.
