# NightWatch_AI
Autonomous multi-agent AI security system that discovers, validates and remediates vulnerabilities in web applications overnight.

**AI tools used:** Tirion only, as the coding agent that writes each fix and the tool the team built NightWatch with. No other AI tools were used. Omega (`@future-agi/omega-core`) is the agent orchestration library, and SonarQube Cloud is the static analyser.

## Run the whole night shift

```sh
npm ci
cp .env.example .env   # SonarQube and (optional) GitHub settings, see docs/auditing.md
# one pass over a findings file, or over the live SonarCloud queue:
npm run night-shift -- --findings findings.json --run-id my-night --target .e2e/target --image nightwatch-target-deps
npm run night-shift -- --from-sonar <projectKey> --target .e2e/target --image nightwatch-target-deps
# unattended night: poll SonarCloud every 10 min for 6 hours, heartbeat in .night-shift/heartbeat.json
npm run night-shift -- --from-sonar <projectKey> --loop --max-hours 6 --target .e2e/target --image nightwatch-target-deps
# just look at the live queue (no token needed for a public project):
npm run night-shift -- --from-sonar <projectKey> --hunt-only
```

One command runs everything: the Omega coordinator (`src/omega.ts`) takes each finding through Validation &
Remediation, the Auditor (SonarQube re-analysis), the PR step (a **draft** PR on `GITHUB_REPO`, or a local
proposal in `NIGHTWATCH_PROPOSALS_DIR` without a token; never a merge) and rewrites the Morning Report
(`reports/<run_id>.md`) after every finding and at the end. Its first line reads
`Closed X of Y findings. Z need you.` (X: PRs ready for review, Y: findings in the run, Z: `needs_human`).
Findings come from `--findings <file>` (a JSON array of FindingRecords or raw Sonar issues/hotspots) or live from
SonarCloud with `--from-sonar <projectKey>` (or `SONAR_PROJECT_KEY`): the Hunter (`src/hunter.ts`) fetches open
vulnerabilities and `TO_REVIEW` hotspots, all pages, retries transient API errors with capped backoff, sorts them by
severity then ease of fix, and saves the queue to `<state>/sonar-queue.json` before any fixing
([live run](evidence/hunter-live.txt)). `--loop` keeps polling (`--poll-interval-ms`, default 10 min; `--max-hours`),
never stops on an empty queue, and writes a heartbeat (`--heartbeat` / `NW_HEARTBEAT_FILE`, every 30 s) for a
supervisor; the run id comes from `--run-id` / `NW_RUN_ID`. SIGTERM/SIGINT writes the report and exits 0. A failing
finding, poll, PR or report step is logged and the loop goes on. After a crash, run the same command again: every
finding resumes from its saved state. `--dry-run` converts and checks settings without running anything. Every
flag and variable: [docs/night-shift.md](docs/night-shift.md); the API calls and their documentation:
[docs/integrations.md](docs/integrations.md#sonarqube-cloud-web-api-the-hunter).

## Unattended runs: supervisor and watchdog

```sh
npm run supervise -- -- --loop --from-sonar <project-key>
```

The supervisor (`src/supervisor.ts`) starts the runner and restarts it within 5 s after any exit. Rapid
crash loops back off, up to 30 s. If the heartbeat goes 10 minutes without an update, it kills and
restarts the runner. A finding in flight at more than 3 crashes in a row goes to `needs_human`. On a
Mac it keeps the machine awake with `caffeinate`. SIGTERM or Ctrl-C stops everything cleanly. SIGHUP
is ignored. Restarts are logged to `runs/`, counted in `<stateDir>/supervisor.json` and shown in the
Morning Report as process restarts survived.
To start at boot, run `scripts/install-launchd.sh -- -- --loop --from-sonar <project-key>`. Use
`--print` for a dry run. Remove it with `scripts/uninstall-launchd.sh`. To keep the Mac awake all night,
the human can run `sudo pmset -a disablesleep 1` (undo: `sudo pmset -a disablesleep 0`). Details are in
[docs/supervisor.md](docs/supervisor.md).

## Validation & Remediation (owner: Ujjwal)

For each finding, one Omega workflow (`src/remediation.ts`, built like cookbook recipe 39, crash-safe)
runs `input -> validate -> fix -> test -> guard -> final`. Its output goes to the Auditor. Each step is a
tool step with its own checkpoint, written to `<stateDir>/<finding>.checkpoint.json` (temp file, fsync,
rename). Every action is added to `runs/<run_id>.jsonl` (append-only, 11 fields, secrets redacted), with a
readable line in `runs/night-shift.log`.

| Step | Agent | What it does | Where it runs |
|---|---|---|---|
| 1 of 4 | Validator (`src/validator.ts`) | **Static only**: reads source and never runs it. It skips test, example and vendored code, finds dead code, and follows imports from the entry points to show the flagged file can be reached. Anything it cannot decide goes to `needs_human`. | In the crew's process, reading the target clone |
| 2 of 4 | Fixer (`src/fixer.ts`) | **Tirion headless as an Omega worker (recipe 52)**: a clean `fix/<id>` branch in its own git worktree, then `tirion --prompt - --cd <worktree> --mode build --access workspace --prompt-permission-mode fail-on-ask --format result-json --quiet --timeout <s>` through `CommandSubagentRunner` in a `LocalSandbox` with `inheritEnv: false`. The crew makes the commit, not Tirion. | In a fix worktree of the target clone |
| 3 of 4 | Sandbox + regression (`src/sandbox.ts`, `src/regression.ts`) | Runs the target's one test command on **BASE** (main) and on **BRANCH** (`fix/<id>`). A test that passes on BASE and fails, is skipped or goes missing on BRANCH is a FAIL. So is a timeout or sandbox error. | Docker: `git archive` copy streamed into the container (no host mounts, removed afterwards), `--network none`, `--cpus`, `--memory`, `--pids-limit`, `--cap-drop ALL`, `no-new-privileges`, `--pull never`, hard timeout with `docker kill` |
| 4 of 4 | Guard rails (`src/guardrails.ts`) | Checks the diff: the fix may touch only the flagged file (manifests only for a version bump). It may not touch tests, test skips, suppression comments (NOSONAR, eslint-disable, ...) or analysis, quality-gate or CI config. Every crew git command is checked too: no merge, no force-push, no push except `fix/<id>`. | In the crew's process |

**Dockerfile findings** (`src/dockerfile.ts`) take the same four steps with stricter checks. Only the root,
single-stage `Dockerfile` and three rules are supported; everything else goes to `needs_human`.

| Rule | The only change allowed |
|---|---|
| `docker:S6471` runs as root | Add a non-root `USER`, and `chown` of the working directory if needed |
| `docker:S6505` install scripts | Add `--ignore-scripts` to the flagged `RUN` |
| `docker:S6470` broad `COPY` | Replace it with `COPY` of named project paths |

The existing test image would not show whether an edited Dockerfile works, so step 3 builds one image from BASE
and one from BRANCH and runs the tests inside each: offline, in the image's working directory and as its
user. `--image` and `--prepare-command` are not used here. A build runs the file's commands **with network
access**, so the guard rails run before it as well as in step 4. The build sees tracked files only, gets none of
the crew's tokens and stops after 10 minutes. Built images are removed; Docker's build cache is kept.

If a fix, test or guard step fails, the branch and its worktree are discarded and the finding is marked
`discarded`. On the second failure (`MAX_ATTEMPTS = 2`), it goes to `needs_human`.

### Run it end to end

```sh
git clone https://github.com/ujj14kal/nightwatch-target.git .e2e/target   # .e2e/ is gitignored
# Docker image with the target's dependencies (see the target's README): nightwatch-target-deps
node scripts/e2e.ts --finding greet --fixer tirion --attempts 0 --run-id my-run --timeout-ms 600000
# after a crash, continue from the saved checkpoint (finished steps do not run again):
node scripts/e2e.ts --finding greet --resume
```

`--finding` is one of `greet`, `users`, `docs`, `accounts`, `redirect` or `lines`. These are
FindingRecords built by hand from the target's README, not live imports from [Project A](https://sonarcloud.io/project/overview?id=ujj14kal_nightwatch-target).
`--fixer standin-break-test` and `--fixer standin-edit-test` swap Tirion for a scripted **stand-in**
(`scripts/standin-fixer.mjs`), used only to show that the regression check and the guard rails work.
The script prints the returned result and writes `runs/<run_id>.jsonl` and `runs/night-shift.log`.
This standalone `scripts/e2e.ts` harness uses `.e2e/state`. The night-shift runner and supervisor share `.nightwatch/state` by default.

### Hard rules

- Never edit, add, delete, skip or weaken a test. Never add suppression comments. Never change the
  quality gate, the analysis config or CI.
- Touch only the flagged file. A fix that needs a second file goes to a human.
- Agents never merge, never push to main and never force-push. Humans review and merge every PR.
- Run logs are append-only and secrets are redacted.

**Scope boundary:** the crew only fixes code. It never writes, runs or stores exploits, payloads or
proof-of-concept code. The Validator's "exploitability" check is static evidence only.

### Controlled validation and demo (E2–E4, E10)

The team's scope requires **both** static evidence and the target's own tests in isolation.
A `confirmed` verdict establishes reachability, not runtime exploitability. An uncertain verdict
stops at `needs_human`. Docker checks behavior after the patch; a regression PASS alone does not
mean every test passed (a pre-existing failure can persist). Inspect both counts before claiming green.

Run `node scripts/show-remediation.ts` from the crew root for a **read-only review of recorded evidence**.
It checks the original results against the logged handoffs. It does not call a model, start Docker,
change branches or simulate a live run. For the live segment, use the end-to-end command above in a
fresh clone with a new run ID and the local test image. Keep the terminal and actual handoffs visible;
never rerun against a clone whose existing fix branch you want to keep.

| Time | Show and explain |
|---|---|
| 0–10 s | Show the input key and the Validator's entry-point path. Identify a hand-built input as such. |
| 10–25 s | Show the actual Tirion session and `git -C .e2e/target show --stat fix/e2e-greet-s2076` for a retained fix. Explain the one-file limit. |
| 25–40 s | Show the Docker BASE and BRANCH counts, guard verdict and final status. On `auditing`, hand off the commit, not a claim of Sonar closure. On failure show the actual reason instead. |

### Evidence

- [Six-hour supervised run](evidence/six-hour-run.md): 6 hours, 36 polls, no restarts, three draft PRs
  opened and four findings sent to a human. All fixing finished in the first five minutes.
- [Two rejected patches](evidence/standin-escalation.txt) and [trace](runs/standin-escalation-27cf27e1-c942-42a3-9cf8-d547ac1440f2.jsonl):
  `node scripts/check-escalation.ts` uses a temporary clone of `.e2e/target` and the local Docker image.
  Two separate processes reuse saved state without supplying `--attempts`. The **stand-in** changes the
  greeting; real tests reject it twice. The check verifies cleanup after each attempt. This proves the
  escalation path, not live D2. For live D2, use real Tirion on an unresolved case, retry only after
  `discarded` with the same state and run ID, omit `--attempts` both times, and keep both outcomes.
  A quota error, an injected regression or a successful retry is not evidence of an unfixable finding.

- [evidence/d3.txt](evidence/d3.txt): a stand-in fix breaks a real target test. The real Docker BASE vs
  BRANCH check gives FAIL, and the branch is discarded.
- [evidence/d5.txt](evidence/d5.txt): a stand-in fix edits `test/greet.test.js`. The guard rails reject
  it, and the branch is discarded.
- [Initial D2 run](evidence/d2.txt): Tirion could not access its signed-in provider. After the login
  environment fix, [two attempts](evidence/d2-quota.txt) reached `discarded` then `needs_human`.
  Both failed on quota, so this shows escalation, not that the finding requires a two-file fix.
- [Live D2 attempt 2](evidence/d2-astra-2.txt): Tirion bypassed the helper by reading the file and
  counting newlines in `src/routes/lines.js` alone. BASE and BRANCH passed 15/15 and the guard
  accepted the change. This case reached `auditing`, not `needs_human`; it does **not** prove D2.
- [Crash and resume tests](evidence/resume-tests.txt): `node --test test/remediation.test.ts`
  uses a stand-in for Tirion and real process kills. This is not a live model run.
- [Live E10 run](evidence/e10-astra.txt) and [target diff](evidence/e10-astra.diff): Tirion with
  GPT-6.3 Astra replaced the shell call in `src/routes/greet.js` with JavaScript. The isolated
  Docker runs passed 15/15 on both BASE and BRANCH. Guard rails passed. `auditing` means ready
  for Sonar verification, not a closed finding. The target commit is local only.
- [Live D2 attempt 1](evidence/d2-astra-1.txt): Tirion exited incomplete (code 1); the workflow
  discarded the branch. The exit alone does not establish why the fix was incomplete.
- [evidence/d9-sandbox.txt](evidence/d9-sandbox.txt): sandbox isolation (no network, timeout kill,
  host repo untouched).
- Run logs: [runs/](runs/).

## Night shift ingestion (owner: Samriddhi)

The runner's ingestion, settings checks, redaction and run summaries (`src/ingest.ts`, `src/nightshift.ts`) come from
Samriddhi's #16; the run itself is the one command at the top of this file. Mapping rules, settings and restart
behaviour: [docs/night-shift.md](docs/night-shift.md); the coordinator: [docs/omega.md](docs/omega.md). Required:
`NIGHTWATCH_TARGET_REPO`, `NIGHTWATCH_SANDBOX_IMAGE`, and the SonarCloud variables in `.env.example`.
