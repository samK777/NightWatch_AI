# Readiness checks, 20 December 2026

**Not cleared for unattended live delivery.** Neither 30-minute check is the six-hour run.

- `hunter-live.txt`: public Project A queue, nine issues. `d1-live-stages.txt` selects timestamp, run ID, agent, action, result prefix and token/cost columns from `d1-live-3`. Real Tirion, Docker (15 passing on each revision) and guard passed. The scanner refused analysis. No target PR was opened. Private raw scanner logs stay local.
- `d13-recovery.txt`: failed timing experiment. The test watchdog was set to 4.5 seconds, shorter than the normal 30-second heartbeat. Four restarts occurred, not the expected one. Do not use this threshold in production. The default is 10 minutes. `d13-watchdog75.txt`: with a 75-second test threshold, a paused empty-queue runner produced exactly one watchdog restart, a new heartbeat after 77.443 seconds and one restart in the report. The supervisor exited cleanly. This does not prove mid-fix recovery.
- `d17-supervised-regression.txt`: synthetic input, scripted fixer and real Docker. Two rejected patches, escalation, 30 polls, graceful stop by external timer. The maximum recorded heartbeat gap was **300.042 s**, outside the five-minute requirement. The runner now targets three minutes to leave scheduling headroom.
- `../runs/d17-idle.jsonl`: follow-up **empty queue**, no model calls, no live scanner or GitHub, `--loop --max-hours 0.502` under the supervisor. 31 polls, 1,807.281 seconds from first to last event, 12 heartbeat records, maximum adjacent gap 180.033 seconds, zero restarts. Supervisor stopped on its own. The report began `Closed 0 of 0 findings. 0 need you.`

## Before a live run

1. Use a stable checkout with Node 22.18+, dependencies, a fresh `.e2e/target` clone and `nightwatch-target-deps` in the active Docker context. Verify Tirion works headlessly under the intended user, with spending capped. Set `NIGHTWATCH_TIRION_BIN` to an absolute executable available outside this session.
2. In the ignored `.env`, set `SONAR_PROJECT_KEY=ujj14kal_nightwatch-target`, `SONAR_ORGANIZATION=ujj14kal`, and `GITHUB_REPO=ujj14kal/nightwatch-target`. Use fresh tokens: Project A Execute Analysis, and target-only contents and pull-request write. Do not put secrets in launch arguments or a plist.
3. First run one finding with `npm run night-shift -- --from-sonar ujj14kal_nightwatch-target --max-findings 1 --run-id preflight-1 --state .nightwatch/preflight-1 --target .e2e/target --image nightwatch-target-deps --entry-point src/server.js --prepare-command 'ln -s /app/node_modules node_modules' --junit-path junit.xml`. Do not use `--allow-blocked-audit`. Verify the branch scan, gate, draft PR URL and report before continuing. Preserve any blocked branch for review. Use a separate clone and state for fault injection.
4. Verify supervisor restarts during fixing. The generated launchd plist passed `plutil -lint`, but the login agent was neither installed nor loaded on the test Mac. A LaunchAgent starts at login, not before login. Keep the laptop powered, lid open and Docker available. See [supervisor](../docs/supervisor.md). Use a stable run ID and state directory across restarts. A new run requires a fresh ID and isolated state.

Do not start an overnight run while the scan or draft delivery is unverified. A valid token or successful public read alone is insufficient.
