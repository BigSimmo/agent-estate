# F80 registry nudge reassignment proposal

`paperclip-registry-nudge.patch` targets Paperclip commit
`89c6e38ad182962d6deb99f58580b822131316f2`. Review and test the overlay against
that commit before considering an install. The overlay adds dedicated POST and
GET routes at `/api/issues/:id/registry-nudge-assignment/:operationId`. The
existing issue, creation, and execution routes keep their current contracts.

The POST uses existing issue read and `tasks:assign` authorization. It accepts
only source and target agent IDs, the expected status version and the observed
update timestamp. The service locks the issue, checks the registry nudge shape,
both sides of the assignment, the revision, and the absence of a reply. Comment
inserts must acquire a foreign-key lock on the issue. It checks for unfinished wake
requests and active or queued runs. It takes a short `SHARE NOWAIT` lock on those
two queue tables because some wake producers insert without first locking the
issue. A conflicting queue writer fails the operation closed with HTTP 409.
There is no queue-table mutation. The transaction updates the assignee and
revision, and inserts the receipt into the existing activity log. The operation
ID is also the receipt ID and an exact replay returns the same receipt.

Undo applies the inverse assignment to the exact post-assignment version. The
operator journal retains both intents and independently verifies the receipt and
resulting issue with reads. Existing REST authentication, ESTOP, patient and
secret filters apply through the guard proxy. The restricted automation role
keeps its current allow-list. The existing agent or board credential used for
nudge creation must also be allowed to assign the requested target.

On a pristine worktree at the pinned commit, run `git apply --check` on the patch.
After applying it, run `pnpm --filter @paperclipai/server exec vitest run src/__tests__/registry-nudge-assignment.test.ts`
with the repository's supported embedded PostgreSQL test dependencies. The tests
exercise competing writes, readback, replay, undo, stale revisions, foreign
targets and queued execution. No runtime schema migration is required.
