# Supervisor and watchdog (`src/supervisor.ts`)

Keeps the night-shift runner (`scripts/night-shift.ts`) alive for an unattended run of several hours, through
crashes, `kill -9`, hangs and reboots.

```sh
npm run supervise -- -- --loop --from-sonar <project-key>
npm run supervise -- --watchdog-ms 300000 -- --loop --from-sonar <project-key> --run-id night-1
```

Everything after the second `--` goes to the runner unchanged. Supervisor options are listed in
`scripts/supervisor.ts`. State and run-log folders come from the runner's `--state` and `--runs`, else
`NIGHTWATCH_STATE_DIR` / `NIGHTWATCH_RUNS_DIR` in the environment, then the runner's `--dotenv FILE`
(default `.env`, fills missing or blank variables), else `.nightwatch/state` and `runs`. The supervisor pins
both absolute paths in the child environment across restarts; restart the supervisor to pick up path changes.
Other dotenv entries are not injected into Node's startup environment. The heartbeat file is the supervisor's `--heartbeat`, else the runner's `--heartbeat`,
else `.night-shift/heartbeat.json`. If both heartbeat flags are supplied they must resolve to the same file.

For `--loop --max-hours H`, the supervisor saves an absolute `deadline_ms` in `supervisor.json` before launch and passes it as `NW_DEADLINE_MS`. Downtime and backoff count toward the limit. Resuming the same run never renews its budget, even if H changes. An expired run exits successfully without spawning. Use `--new-run` without a fixed run ID, or choose a different ID, for a fresh budget. At the deadline the supervisor requests shutdown, not a crash restart; the runner stops dispatching findings, retries, audits and PRs. Once the leader exits, remaining members of its detached process group are killed.

## One owner per state directory

Use a local filesystem with working SQLite file locks and a separate heartbeat path for each independent
state directory. Before recovery or launch the supervisor takes an exclusive transaction on
`<stateDir>/supervisor.lock.sqlite` and rechecks the state it read. A competing start fails without
signalling the owner or writing its state, even during backoff or with `--new-run`. The OS releases
the lock on process death. **Never delete or replace the lock file**; its presence is normal when idle.
This coordinates updated supervisors, not direct runner invocations or older supervisors; stop those first.

If the saved runner and its group are gone, recovery proceeds. A live runner can be stopped automatically
only when its group exists and a fresh, non-future heartbeat matches both the saved PID and saved run ID.
The supervisor waits for exit after SIGTERM and, if needed, SIGKILL. A conflicting live heartbeat, uncertain
ownership or an unconfirmed exit blocks launch. Retry when a valid heartbeat arrives. If this persists,
stop automatic restarts, inspect the recorded PID and group and verify no runner remains before repairing
`supervisor.json`. A `launching: true` record means the supervisor died between recording intent and
publishing the PID; verify there is no runner, then remove that field and set `child_pid` to `null`,
retaining the run ID and deadline. Do not signal a process based only on a saved PID.

## What it does

| Event | Behaviour |
|---|---|
| Start | Spawns `node scripts/night-shift.ts <args>` in its own process group. Sets `NW_RUN_ID` (run id) and `NW_HEARTBEAT_FILE` (default `.night-shift/heartbeat.json`), with `PATH` fixed to `SAFE_PATH` (`src/paths.ts`). |
| Unexpected exit before the deadline (crash, exception, `kill -9`, OOM, exit 0 or nonzero) | Logged with its exit code or signal, then restarted after 1 s. Each rapid crash in a row (the runner lived under 60 s) doubles the delay, up to 30 s. |
| Hang | The runner writes `{ts, pid, run_id}` to the heartbeat file at least every 60 s. If the heartbeat is older than 10 min (`--watchdog-ms`), the supervisor SIGKILLs the runner's process group and restarts it. |
| Crash loop | At each crash it reads `<stateDir>/*.state.json`. A finding in an in-flight status (`validating`, `fixing`, `testing`, `auditing`) at more than 3 crashes in a row (`--crash-loop-limit`) is set to `needs_human` with `last_error: "crash loop: N restarts"` (atomic write). This is logged and the run goes on. |
| Sleep (macOS) | While the runner runs, `/usr/bin/caffeinate -dimsu -w <runner pid>` keeps the Mac awake. It is skipped with a log line if caffeinate is missing, and skipped on other systems. `--no-caffeinate` turns it off. |
| SIGTERM / SIGINT | Sends SIGTERM to the runner, SIGKILLs its group after 30 s (`--stop-timeout-ms`), then exits 0 without a restart. |
| SIGHUP | Ignored, so closing the terminal does not stop the crew. |

## Records

* `runs/<run_id>.jsonl` gets one 11-field line per event (`src/runlog.ts`, agent `system`, secrets redacted).
  The actions are `start`, `process start`, `crash`, `restart`, `watchdog kill`, `crash loop`, `keep awake`,
  `stop`, `process stop` and `stopped`. `runs/night-shift.log` gets the readable form:
  `03:12 system process stopped (signal SIGKILL)`, then `03:13 system restarted (restart 1)`.
* `<stateDir>/supervisor.json` holds `run_id`, `restarts`, `starts`, `crash_streak`, `child_pid` and
  `last_exit`, written atomically. A new supervisor process (launchd, reboot) reads it and keeps the run id
  and the restart count. `--new-run` starts a fresh run. A runner left behind by a killed supervisor is
  stopped before a new one starts, but only if the heartbeat names its pid and run id and is fresh.
* **Morning Report:** under *Run health*, `- Process restarts survived (supervisor): N` counts the `system`
  `restart` lines in the run log. The value is also in the report JSON as `process_restarts`.

## Start at boot (launchd)

```sh
scripts/install-launchd.sh --print -- -- --loop --from-sonar <project-key>   # dry run: prints the plist
scripts/install-launchd.sh -- -- --loop --from-sonar <project-key>           # installs and starts it
scripts/uninstall-launchd.sh
```

The template is `deploy/com.nightwatch.crew.plist`, with `RunAtLoad`, `KeepAlive` only after unsuccessful exit, and `ThrottleInterval 5`. Reinstall existing agents to pick up this policy.
Its working directory is the repo, and stdout and stderr go to `runs/launchd.*.log`. `PATH` is fixed and
includes `/opt/homebrew/bin` and `/usr/local/bin` for node, docker and tirion. The installer fills in the
absolute repo path (`--repo`, default this checkout) and the node path (`--node`, default Homebrew's). It
writes `~/Library/LaunchAgents/com.nightwatch.crew.plist` and runs `launchctl bootstrap gui/$(id -u)`.
A LaunchAgent starts at login. For a reboot with nobody present, turn on automatic login for this user.

**For the human only:** caffeinate stops idle sleep while the runner is alive. To keep the Mac awake for
the whole night, even on battery or with the lid closed, run `sudo pmset -a sleep 0 disablesleep 1` before
you leave. Undo it with `sudo pmset -a disablesleep 0`. The crew never runs `sudo`.
