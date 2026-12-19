# Stale execution-lock release (sweeper)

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
