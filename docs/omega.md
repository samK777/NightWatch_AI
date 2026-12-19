# Omega coordinator (`src/omega.ts`)

`runOmega(findings, options)` is the loop between the Hunter and the Auditor. It adds no state of its own:
everything it needs to recover is in `stateDir`, written by the Remediation workflow
(`<finding>.state.json`, `<finding>.checkpoint.json`) and the Auditor (`<finding>.audit.json`).

```
Hunter findings -> parseFindingRecord + key check -> queue (one item per finding)
  -> route from saved state
       nothing saved                 run       runRemediation(finding, opts)
       discarded, attempts left      retry     runRemediation(finding, opts)  (attempts read from saved state)
       queued/validating/fixing/
       testing/auditing              resume    resumeRemediation(key, { ...opts, finding })
       pr_opened/needs_human/skipped terminal  nothing; never touched again
  -> status "auditing"  -> runAudit(auditInputFrom(...))   pass | reject -> discarded/needs_human | blocked -> needs_human
  -> pass, options.pr set -> runPr(...)  draft PR or local proposal -> pr_opened | blocked -> needs_human
  -> options.report set   -> writeReport(...) after every finding and once at the end
  -> a discarded finding with attempts left goes to the back of the queue (at most MAX_ATTEMPTS passes per call)
```

* **PR step and report** (`options.pr`, `options.report`) are opt-in; `scripts/night-shift.ts` sets both. A PR step
  that throws is logged (`pr error`), its error is saved in `last_error`, the finding stays `auditing` and the next
  call resumes it and tries again. A report write that fails is logged (`report error`) and the loop goes on;
  the summary carries the last `report` (paths and line 1) or `report_error`.

* **Isolation.** Each finding runs in its own try/catch. `needs_human`, `skipped`, `discarded` and unexpected errors
  are recorded in the summary and the loop continues. Nothing waits for a human.
* **Crash recovery.** After a restart call `runOmega` again with the same findings and `stateDir`. Do not pass a
  `runId` unless you want to override: a resumed finding keeps the run id saved in its checkpoint.
  `runRemediation` deletes a checkpoint, so the coordinator only calls it for new or discarded findings.
* **Dispositions.** `ready_for_pr` (audited, state stays `auditing`: no PR step set, or it threw), `pr_opened`, `needs_human`,
  `skipped`, `discarded` (retry next call), `failed` (saved state kept; next call resumes), `invalid`, `duplicate`.
* **Key check.** `parseFindingRecord` accepts any non-empty key, but state files use a lossy stem of it, so the
  coordinator also requires `[A-Za-z0-9._-]` and no `..` (the rule in the handoff) and reports other keys as `invalid`.
* **Concurrency** defaults to 1 (sandbox, worktrees and the scanner are heavy); raise it with `concurrency`.
* A resume of an already-finished finding returns its saved handoff without redoing a step, but does add 1 to `restarts`.
