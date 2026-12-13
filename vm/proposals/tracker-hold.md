# JOSA-543 — tracking-only records (review only)

Do not apply to production. The native patch targets Paperclip 89c6e38ad182962d6deb99f58580b822131316f2. The SQL is not a migration. Neither file grants release authority. The disputed Done record is evidence, not a canary: never check it out, resume it or change its status to test this.

## Reproduce in isolation

Use a disposable source checkout at the pinned revision. Check and apply tracker-native.patch there, then run `node vm/verification/tracker-native.mjs <checkout>/server/src/services/recovery/assigned-work-sweep.ts` from the estate root (Node 24+). Only the two extracted functions run; persistence is mocked. The unpatched source must fail the held case.

Copy vm/verification/tracker-replay.mjs and vm/proposals/tracker-hold.sql preserving sibling directories into a disposable package with @electric-sql/pglite 0.6.3. Run `node verification/tracker-replay.mjs`. The in-memory control must reproduce v6 before the protected cases pass. `--control` deliberately omits the guard and must fail the first denial. This is a reduced schema, not a concurrency or API test.

## Release gates

- Compare installed sources, role memberships, trigger order, schema and queued work against a private staging copy. Inventory legacy text matches, existing terminal/locked rows and label types. A terminal or locked held row can reject even unrelated updates. No blanket backfill. Reconcile those records separately without wakes.
- Check ordinary writers cannot assume the release role. Test the API, review and comment paths, retries, simultaneous claims, expired leases, and lock cleanup with synthetic issues and outbound dispatch disabled. Verify an ordinary completed assignment still closes and releases. A held record must never start a worker, even if a queue entry predates the hold. The trigger alone does not protect separate queue tables, deletion, or ordinary assignment proof.
- Obtain independent review, a tested restore point and Josh's exact approval before any installation, DB change, role setup or live correction. No role grants in this proposal. Release is a separate authorized transition to unlocked backlog, never a combined dispatch or completion.
- Stop on an unexpected wake, missing receipt or rejected legitimate write. Keep writers quiescent. Under approved rollback restore prior binaries and the reviewed prior trigger/function definitions (remove only newly introduced objects if previously absent), preserve issue history and reconcile pending events before resuming. Do not replay uncertain dispatches.
- Acceptance requires independent receipts and release on all six routes, missed-sweep alert/recovery, Perth digest, isolated restore and at least 48 hours of representative observation. A green fixture suite does not authorize rollout.
