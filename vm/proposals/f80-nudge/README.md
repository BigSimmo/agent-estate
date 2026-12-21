# F80 registry nudge reassignment proposal

`paperclip-registry-nudge.patch` targets Paperclip commit
`89c6e38ad182962d6deb99f58580b822131316f2`. Review and test the overlay against
that commit before considering an install. The overlay adds dedicated POST and
GET routes at `/api/issues/:id/registry-nudge-assignment/:operationId`. The
existing issue, creation, and execution routes keep their current contracts.

The normal create route uses its existing idempotency key and accepts an
`X-Paperclip-Registry-Nudge-Creation` signal carrying that key. A qualifying
native insert records a permanent creation receipt in the same transaction.
Existing rows, title collisions, and idempotency mappings alone do not acquire
this provenance. The assignment POST uses existing issue read and `tasks:assign`
authorization and requires the creation receipt. The service locks the issue,
checks the assignee and revision, and refuses replies, unfinished wake requests,
and active or queued runs. Comment inserts acquire a foreign-key lock on the
issue. The transaction updates the assignee and revision and inserts a receipt
into the existing activity log. The operation ID is also the receipt ID and an
exact replay returns the same receipt.

Undo cites the original native assignment receipt and applies its inverse to
that receipt's exact post-assignment version. The operator journal closes a
known commit from its receipt even if current readback shows the issue changed
or cannot be verified. Those cases disable inverse undo. Existing REST authentication, ESTOP, patient and
secret filters apply through the guard proxy. The restricted automation role
keeps its current allow-list. The existing agent or board credential used for
nudge creation must also be allowed to assign the requested target.

Migration `0514_registry_nudge_enqueue_fence.sql` and its journal entry are part
of the overlay. The two enqueue triggers lock only issues with server-owned
registry provenance. After a registry reassignment, they compare an assignment,
status-change, assignment-recovery, or blocker-resolved wake's selected agent
with the current owner under the issue lock. The comparison still applies after
promotion to `todo`. Ordinary issues, nudges with no reassignment, the current
owner, and other reasons such as mentions retain their existing behavior.
The assignment route refuses if either trigger is absent
or disabled. It does not take queue-table locks, dispatch runs, or cancel work.

On a pristine worktree at the pinned commit, run `git apply --check` on the patch.
After applying it, run `pnpm --filter @paperclipai/server exec vitest run src/__tests__/registry-nudge-assignment.test.ts`
with the repository's supported embedded PostgreSQL test dependencies. The tests
exercise competing writes, readback, replay, undo, legacy collisions, stale
revisions, foreign targets and a wake selected before reassignment commits.

For rollback, withdraw the overlay's mutation route before applying a reviewed
rollback migration containing the statements below. Keep the receipt history and
existing assignments. Do not remove the applied migration's journal record.

```sql
DROP TRIGGER IF EXISTS paperclip_registry_nudge_wake_fence ON agent_wakeup_requests;
DROP TRIGGER IF EXISTS paperclip_registry_nudge_run_fence ON heartbeat_runs;
DROP FUNCTION IF EXISTS paperclip_registry_nudge_check_enqueue();
```
