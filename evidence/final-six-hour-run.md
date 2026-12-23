# Final six-hour run, 22 December 2026

**Run `final-six-hour` worked unattended for 6 hours on merged `main` (`17031a5`) and closed 9 of 9 SonarCloud findings with draft PRs.**

- Time: 2026-12-22T11:03:35Z to 17:03:35Z (UTC), started under the supervisor (`scripts/supervisor.ts`) with `--loop --max-hours 6 --from-sonar ujj14kal_nightwatch-target`, and stopped by its own deadline.
- Target: a fresh clone of `ujj14kal/nightwatch-target` `main` (`8208981`), after the earlier fix PRs were closed without merging.
- Result: draft PRs [#10](https://github.com/ujj14kal/nightwatch-target/pull/10) to [#18](https://github.com/ujj14kal/nightwatch-target/pull/18); 0 need a human, 0 skipped, 0 unfinished. Nothing was merged.
- Two first attempts were rejected by SonarCloud (`src/lib/shell.js`, which added a new path traversal, and `src/routes/redirect.js`). Both passed on the retry, which included the rejection reason.
- Log: 491 lines, 35 polls, 121 heartbeat lines; the longest gap between lines is 3.5 minutes. No crashes, restarts or poll errors were logged. SonarCloud returned HTTP 502 once and the hunter retried.
- Tirion: 523,122 input and 4,056 output tokens, about USD 0.91.

## What this does and does not show

- All fixing finished in the first 13 minutes; the rest of the run is supervised polling with heartbeats.
- Nothing crashed, so this run is not evidence of crash recovery. See [d13-recovery.txt](d13-recovery.txt) and the resume tests.

## Files

- [Run log](../runs/final-six-hour.jsonl)
- [Morning Report (PDF)](../reports/final-six-hour.pdf), [Markdown](../reports/final-six-hour.md) and [JSON](../reports/final-six-hour.json)
