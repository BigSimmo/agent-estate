# Stale execution-lock release (sweeper)

_Last updated: 2026-12-24 by Claude. Last checked: 2027-01-01 by Claude._

A run that ends without releasing its issue leaves `checkoutRunId` / `executionRunId` set. The board then refuses close or cancel with HTTP 409 "an agent currently owns execution", even though the owner is idle. The sweeper (`vm/services/paperclip-sweeper.mjs`) now clears such locks, conservatively.

## When it releases

All of these must hold, or the issue is listed under `staleLocks.held` with the reason:

- The issue is execution-locked and names at least one run id, and carries no execution-recovery hold (`executionBlocker`, `recoveryHold`, `executionRecovery`, ...). Tracking-only issues are never touched.
- Every named run is terminal (`succeeded`, `completed`, `interrupted`, `failed`, `cancelled`, `timed_out`) or returns 404, and ended at least 30 minutes ago (`finishedAt`, else `completedAt`/`endedAt`/`updatedAt`; for a 404 run, the lock's `executionLockedAt`). Upstream Paperclip uses the same "terminal or missing" test (`server/src/services/issues.ts`, `heartbeatRunIsTerminalOrMissing`).
- No owning agent (`executionAgentId`, `assigneeAgentId`, `checkedOutBy`) is `running` on this issue according to the company run feed. If an owner is running and the feed is unreadable, it holds.
- The sidecar's `/worker-leases/status` is readable and shows no lease for the issue, both in the snapshot and again just before the write.
- A fresh `GET /api/issues/:id` just before the write shows the same lock, assignee and status.

At most 10 issues are released per pass. ESTOP is re-checked before each write. A dry run only lists `staleLocks.candidates`.

## What it calls

- `GET /api/heartbeat-runs/:runId` (automation key) to read each run.
- `POST /api/issues/:id/admin/force-release` (writer key, which must be a board API key: the upstream route calls `assertBoard` and needs a user context). It clears the lock fields and keeps the assignee and status. The route has no compare-and-set, so the response's `previous` run ids are compared with the expected ones; a mismatch is reported under `pendingReconciliation` (`lock_changed_during_release`), not as a release.
- `POST /api/issues/:id/comments` with a PHI-checked note naming the run id and its final state.

A 401/403 on the release stops further releases in that pass.

## Switch

`PAPERCLIP_STALE_LOCK_RELEASE=off` (or the `staleLockRelease: 'off'` option) disables it. Results are in the sweep report and the daemon log line under `staleLocks`.

## Related gate

"Agent in error" alert auto-close is now held (`alertAutoCloseFailures`) while the alert issue is execution-locked, has a worker lease, or lease state is unavailable, and it re-checks lock and lease just before writing.

## Queued-run holds

**Cause.** When an agent is at its concurrency cap (for example antigravity running 3 of 3), a new assignment gets a heartbeat run in status `queued` with `startedAt: null` and `execution.cause: agent_at_capacity`. The issue shows `todo` with no lock fields, yet while that never-started run exists Paperclip refuses any assignee change with HTTP 409 `MCP_ACTIVE_EXECUTION` ("An agent currently owns execution"). Cancelling a run (`POST /api/heartbeat-runs/:runId/cancel`) is board-only, so an agent key gets 403 `board_access_required`. The stale-lock pass only handles terminal or missing runs on locked issues, so it never frees these.

**Report (always, read-only).** `queuedHolds.report` lists, per agent with at least one queued `agent_at_capacity` run: `agentId`, `queuedCount`, `runningCount`, `maxConcurrentRuns`, `oldestAgeMinutes`, and `backlog: true` when `queuedCount >= 10` or the oldest run is 60+ minutes old. Ids and numbers only, never titles.

**Release rule (the TAKEN IN-THREAD marker).** An open issue (`todo` or `backlog`, not execution-locked) is released only when all of these hold:

- Its only run holds are `queued` runs with `startedAt` null (finished runs do not count). A started or running run is never touched.
- A board user (comment `authorUserId` set, `authorAgentId` null, not deleted) posted a comment containing `TAKEN IN-THREAD` (case-insensitive) created after the newest queued run's `createdAt`. Agent comments, and notes older than the run, do not count.
- ESTOP is clear, and a re-read just before the write shows the same assignee, no lock, and exactly the same runs still queued and unstarted.

Then the sweeper (writer key, which must be a board key) calls `POST /api/heartbeat-runs/:runId/cancel`, `PATCH /api/issues/:id` with `assigneeAgentId: null` (status kept), and posts a short PHI-checked comment naming the cancelled run id. At most 10 issues have cancels attempted per pass (failed unassigns count toward the cap); the sweeper's own comment never contains the marker; a 401/403 stops further releases and is listed under `queuedHolds.failures`. If the runs were cancelled but the unassign failed, it is added to `pendingReconciliation`.

**Switch.** `PAPERCLIP_QUEUED_HOLD_RELEASE=off` (or the `queuedHoldRelease: 'off'` option) disables the writes; the report stays on. Results are under `queuedHolds: {report, released, held, failures}` in the sweep report. A dry run writes nothing.

## Close requests (21 Dec 2026)

**Why.** The claude.ai Paperclip connector and agent keys get `409 MCP_ACTIVE_EXECUTION` (or a 403) when they try to close a task that has a queued or running run. On 21 Dec 15 tasks the owner had approved closing stayed open for this reason alone.

**How to ask.** On an open task only (any comment on a closed task reopens it), post a comment whose **first line** starts `CLOSE-REQUEST: done` or `CLOSE-REQUEST: cancelled`, followed by the reason. A `done` request also needs a `[PROOF] command=... exit_code=0` (or `verified_at=...`) line on the task, at the start of a line, in the request or an earlier comment; the sweeper's own notes do not count, and without one it is held as `proof_missing`. Clinical tasks and tasks waiting on Josh are held for every requester (`owner_closes_only`): he closes those himself. A later `CLOSE-REQUEST: keep` from an allowed author withdraws it. Allowed authors: board users (`authorUserId` set, `authorAgentId` null: Josh, and Claude threads writing through the connector) and agents whose ids are in `PAPERCLIP_CLOSE_REQUEST_AGENT_IDS` (comma list).

**What the sweeper does** (`runCloseRequestPass`, each 5-minute pass): reads comments only on open issues updated in the last 48 h (at most 120 reads, cached reads reused), takes the newest allowed request, re-reads the issue, then `PATCH /api/issues/:id {status, comment}` with its board key. The board stops the issue's active run when the status changes. If the PATCH still returns 409, it cancels each non-terminal run once (`POST /api/heartbeat-runs/:id/cancel`) and retries the PATCH once, then reads the issue back to confirm. Partial cancels go to `pendingReconciliation`.

**Limits.** At most 10 closes per pass; ESTOP stops all writes; tracking-only issues are held; dry run writes nothing; no writer key = no writes. Results: `report.closeRequests` (`requested`, `closed`, `held`, `failures`) and one log field.

**Switch.** `PAPERCLIP_CLOSE_REQUEST=off` (default on). Undo: set it off, or restore the previous `paperclip-sweeper.mjs`; a closed task is reopened by setting its status back.
