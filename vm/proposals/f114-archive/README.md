# Conditional Paperclip inbox archive for F114

This source overlay targets Paperclip core commit `89c6e38ad182962d6deb99f58580b822131316f2`. It is a server dependency for Paperclip task archive and undo in `registry/archive_execute.py`. The estate review checkout does not install it.

The dedicated `POST /api/issues/{id}/inbox-archive/f114` route requires an authenticated board key and a matching company, and operates on that board user's inbox. The guarded ingress and the runner's canonical ESTOP check both remain required for use. An unchanged Paperclip server lacks the endpoint and the runner fails closed.

Archive validates the saved completion state and latest activity, age, holds and execution locks in the transaction, then inserts only if the user's archive is absent. Rollback and undo delete only the matching archive UUID and recorded revision. Native re-archive preserves the row UUID and advances its revision, so a newer archive survives. The journal persists the operation UUID before sending. If a response is lost, the same journal can safely request undo. Undo records a tombstone even if the archive did not arrive yet, and a later same-UUID archive cannot recreate it. Native inbox activity records provide the receipts and are written in the same transaction.

Test against the pinned Paperclip source with its installed test dependencies:

```sh
git apply --check /path/to/paperclip-89c6e38.patch
git apply /path/to/paperclip-89c6e38.patch
pnpm exec vitest run server/src/__tests__/inbox-archive-routes.test.ts
```
