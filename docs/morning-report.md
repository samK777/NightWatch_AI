# Morning Security Report (Auditing stage, step 5; owner: Avichal)

`src/audit/reporter.ts` builds one read-only summary of a night run from what the run recorded:

| Source | Written by |
|---|---|
| `<stateDir>/<finding>.state.json` | Remediation workflow, Auditor, PR step |
| `<stateDir>/<finding>.audit.json` | Auditor (decision and SonarQube evidence) |
| `<stateDir>/<finding>.pr.json` | PR step (draft PR or local proposal) |
| `<runsDir>/<run_id>.jsonl` | every agent (tokens, cost, time, resumes) |

It calls no model, no SonarQube and no GitHub, so it cannot claim anything the records do not show. Findings of
other runs and unreadable files are ignored; a torn last log line after a crash is counted, not fatal.

```sh
node scripts/morning-report.ts --run-id my-run [--state .e2e/state] [--runs runs] [--out reports]
```

Line 1 of the markdown is `Closed X of Y findings. Z need you.` (X: `pr_opened`, Y: all findings of the run,
Z: `needs_human`). `npm run night-shift` rewrites the report after every finding and at the end of the run.

It writes `reports/<run_id>.md` and `reports/<run_id>.json` (`--out` defaults to `NIGHTWATCH_REPORTS_DIR`).
Run it from the project root: `--state`, `--runs` and `--out` must be folders inside it, anything else is refused.
Sections: Summary, PRs ready for review, Rejected fixes, Needs a human, Skipped, Unfinished, SonarQube
re-analysis and Run health (resumes, restarts, process restarts survived under the supervisor, and actions, tokens, cost and time per agent).

Any finding not in a terminal status (`pr_opened`, `needs_human`, `skipped`) is listed as **unfinished**, never as
fixed. Secrets are redacted in both files.
