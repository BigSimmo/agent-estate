# Historical execution receipt (review candidate)

A previous assignee can fail before performing any work. The board may later give the task to another agent. The normal recovery command requires the same owner because that command may continue the failed run. This proposal keeps that check intact. It adds a separate board operation for recording a verified no-effect outcome without requesting continuation.

## Scope

The proposed POST route is `/api/issues/:id/recovery-actions/record-historical`. A signed-in board operator with runtime management permission must independently inspect the provider evidence and attest that the process stopped without performing the action. A quota error alone cannot establish that. No automatic classification is included.

The request names both owners, the action, run and predecessor, the issue timestamp and status version, and the provider outcome with evidence. The handler locks the issue, recovery and run in a serializable transaction. It requires a settled legacy failure on a reassigned idle todo issue and refuses competing work, active leases, retained workspaces, changes in ownership, or an existing decision. The native receipt writer records the outcome and the activity event in one transaction. A second request fails closed. The route leaves the existing run, issue and assignment unchanged. A future task dispatch still needs its own authorization and fresh admission.

The board must explicitly set `releaseHistoricalHold` to true. This retires the old dispatch hold and preserves its contents in the receipt. It permits future separately authorized work. It does not schedule anything. No agent credential can submit a board decision.

## Reproduce offline

Use Node 24. Extract the published `@paperclipai/server@2026.1207.0` tarball into an isolated fixture. Set `PAPERCLIP_FIXTURE_DIST` to the absolute path of its `package/dist`. In a separate disposable folder install `@electric-sql/pglite@0.3.14`, `drizzle-orm@0.44.7` and `zod@4.1.12` without install scripts. Set `PAPERCLIP_FIXTURE_PG` to that folder. From here run `node --test historical.test.mjs transaction.test.mjs`. Missing fixture variables skip the corresponding checks. Skips do not count as release evidence.

The tests use the generated route and native receipt writer against synthetic PostgreSQL tables in memory. Authentication, permission decisions, notification delivery and the activity sink use test doubles. No live authorization or full service behavior is asserted.

## Release boundary

`candidate.mjs` returns source strings in memory for pinned input files. No installer, migration, credential, live identifiers or dispatch is included. Independently review the exact revision. Before installation, verify the owner-approved revision, fingerprint the installed files, verify the emergency stop is clear, drain the service in the approved maintenance window, back up the affected files and stage a one-step restore of the entire file set. Check sign-in, ordinary resolve refusal, actor permissions, transaction rollback, no replay and blocker readback on a disposable full server first. Restore on failed acceptance. Never undo an audited receipt by erasing its history.
