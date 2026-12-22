# Dockerfile support: live checks, 21 December 2026

**All three Dockerfile findings that the six-hour run handed to a human now have draft PRs.** The first live run failed, and it exposed a separate bug in how fixes were verified on SonarCloud. Both runs are recorded here.

This code is newer than the [six-hour run](six-hour-run.md), which did not include it. No six-hour run has been done on this version.

## Run 1, `dockerfile-live-1`: 0 of 3

Every fix passed the guard rails and all 15 tests in images built from BASE and from BRANCH. SonarCloud reported each flagged issue gone and no new security issues, but the quality gate failed all six attempts with `new_security_rating=5`.

The cause was not the fixes. All fixes are analysed on the main branch of one shared verify project. The six-hour run's rejected redirect fix (S5146) had left an issue there that still counted as "new code", so the gate stayed red for every later fix. The six-hour run did not show this because the redirect was the last fix it analysed.

The Auditor now rescans the code before the fix after any failed gate, under its own project version. The gate itself and its conditions were not changed or bypassed.

## Run 2, `dockerfile-live-2`: 3 of 3

| Finding | Change | Result |
|---|---|---|
| S6505 install scripts | `--ignore-scripts` on `npm ci` | Draft PR [#6](https://github.com/ujj14kal/nightwatch-target/pull/6), first attempt |
| S6471 runs as root | `USER node` and `chown` of `/app` | Draft PR [#7](https://github.com/ujj14kal/nightwatch-target/pull/7), first attempt |
| S6470 broad `COPY` | Copies `src`, `test` and `docs` by name | Draft PR [#8](https://github.com/ujj14kal/nightwatch-target/pull/8), second attempt |

The verify project was still red when this run started, so S6470's first attempt was rejected. That triggered the reset, and the gate returned to green on the next fix.

The three PRs edit nearby lines of the same file, so they may conflict and should be merged one at a time. Nothing was merged by the crew.

## Limits

- After a rejection caused by a bad fix, the reset runs before the next audit. If the reset itself fails, the next fix can be wrongly rejected once, and that rejection triggers another reset.
- The findings were loaded from a file holding three records copied from the live SonarCloud queue.
- Tirion's estimated model cost was USD 0.34 for run 1 and USD 0.31 for run 2.

## Files

- Run 1: [log](../runs/dockerfile-live-1.jsonl), [Morning Report](../reports/dockerfile-live-1.md)
- Run 2: [log](../runs/dockerfile-live-2.jsonl), [Morning Report](../reports/dockerfile-live-2.md)
