# Open redirect: live check, 21 December 2026 (UTC)

**The redirect finding (S5146) that the [six-hour run](six-hour-run.md) handed to a human now has a draft PR:** [#9](https://github.com/ujj14kal/nightwatch-target/pull/9).

Run `redirect-live-1` used Tirion, Docker and SonarCloud. All 15 tests passed on BASE and BRANCH, the guard rails passed, and SonarCloud reported the original issue gone with no new security issues. Tirion's estimated model cost was USD 0.07.

## What this does and does not show

- The fix passed on its **first** attempt. This version also tells Tirion why an earlier attempt was rejected, but that feedback was not needed here. It is covered by automated tests only, and this run is not evidence that it improves fixes.
- The finding was loaded from a file holding one record copied from the live SonarCloud queue.

## Files

- [Log](../runs/redirect-live-1.jsonl), [Morning Report](../reports/redirect-live-1.md)
