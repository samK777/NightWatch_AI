# Pull-the-plug recovery, 23 December 2026

**Run `demo-plug-140721` was force-killed while Tirion was fixing a finding, and NightWatch recovered and finished the fix by itself: draft PR [#21](https://github.com/ujj14kal/nightwatch-target/pull/21).**

Started with `bash scripts/demo-pull-the-plug.sh`: one SonarCloud finding (`jssecurity:S3649`, SQL injection in `src/routes/users.js`), real Tirion, Docker and SonarCloud, under the supervisor.

| Time (UTC) | What happened |
|---|---|
| 08:37:27 | Validator passed; Tirion started the fix (step 2 of 4) |
| 08:37:36 | `kill -9` on the runner's process group: `crash: signal SIGKILL` |
| 08:37:37 | Supervisor restarted the runner (`restart 1`) |
| 08:37:39 | `resume: picked up again from step 2 of 4`; validation was not repeated |
| 08:37:58 | Tests: BASE 15 passed, BRANCH 15 passed; guard rails passed |
| 08:38:29 | SonarCloud: original issue gone, no new security issues, quality gate OK |
| 08:38:37 | Draft PR #21 opened |

The Morning Report counts 1 resume and 1 process restart survived.

## What this does and does not show

- The interrupted checkout was moved aside as a recovery branch (clean: nothing had been written yet) and the fix restarted on a fresh branch from `main`.
- After the restart, Tirion reported the file already used a parameterized query. The final diff is the correct one-line fix, but the restarted Tirion may not have written it: the killed session may have finished it, for example through Tirion's background service, which the kill does not reach. Not confirmed.

## Files

- [Run log](../runs/demo-plug-140721.jsonl), [Morning Report (PDF)](../reports/demo-plug-140721.pdf), [Markdown](../reports/demo-plug-140721.md), [JSON](../reports/demo-plug-140721.json)
