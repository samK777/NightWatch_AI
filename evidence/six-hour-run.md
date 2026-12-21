# Six-hour supervised run, 21 December 2026

**NightWatch ran for 6 hours with no crashes, restarts or poll errors, then stopped at its deadline.** It opened three draft PRs and sent four findings to a human.

Run ID `six-hour-1`, code at the tree merged in #19 (`b23a53d`), target [`ujj14kal/nightwatch-target`](https://github.com/ujj14kal/nightwatch-target).

| Check | Result |
|---|---|
| Start and stop (IST) | 15:11:39 to 21:11:39, 6.00 hours |
| How it stopped | `max-hours deadline reached`, exit code 0 |
| Crashes, restarts, resumes | 0 |
| SonarCloud polls | 36, with 0 errors |
| Heartbeat log lines | 121, longest gap 210 s (limit 300 s) |
| Fix attempts by Tirion | 5 |
| Tokens | 247,701 in, 1,990 out |
| Model cost | USD 0.44, as estimated by Tirion |

## Findings

SonarCloud listed nine open findings. Two already had draft PRs from earlier live runs, so their saved state was copied in and the crew skipped them. The other seven were processed in this run.

| Finding | File | Result |
|---|---|---|
| S2076 command injection | `src/lib/shell.js` | Draft PR [#3](https://github.com/ujj14kal/nightwatch-target/pull/3) |
| S2083 path traversal | `src/routes/docs.js` | Draft PR [#4](https://github.com/ujj14kal/nightwatch-target/pull/4) |
| S2076 command injection | `src/routes/greet.js` | Draft PR [#5](https://github.com/ujj14kal/nightwatch-target/pull/5) |
| S5146 open redirect | `src/routes/redirect.js` | Needs a human: SonarCloud rejected both attempts |
| S6470, S6505, S6471 | `Dockerfile` | Needs a human: the Validator supports JS/TS files only, so no fix was attempted |
| S3649 SQL injection | `src/routes/users.js` | Skipped: draft PR [#2](https://github.com/ujj14kal/nightwatch-target/pull/2) from `final-live-1`, earlier the same day |
| S4790 weak hash | `src/routes/accounts.js` | Skipped: draft PR [#1](https://github.com/ujj14kal/nightwatch-target/pull/1) from `live-verify-3`, the day before |

For each new PR, the target's 15 tests passed in Docker before and after the fix, the guard rails passed, and SonarCloud reported the original issue gone with no new security issues. Nothing was merged.

The Morning Report counts only the seven findings processed here: "Closed 3 of 7 findings. 4 need you." "Closed" means a draft PR was opened. The findings stay open on SonarCloud until the PRs are merged.

## What this does and does not show

- All fixing finished in the first five minutes. The other 35 polls found no new work. This shows six hours of supervised operation, not six hours of continuous fixing.
- Nothing crashed, so this run is not evidence of crash recovery. See the separate drills in [readiness.md](readiness.md).
- The run was started from a terminal session, not by launchd or after a reboot.

## Files

- [Run log](../runs/six-hour-1.jsonl): every step, with time, agent, result, tokens and cost.
- [Morning Report (PDF)](../reports/six-hour-1.pdf), generated from the saved run records, and the [original JSON](../reports/six-hour-1.json).
- [Pre-run live check log](../runs/final-live-1.jsonl) and [report](../reports/final-live-1.md): the one-finding run that opened PR #2 on the same code.
