# Paperclip issue content precondition

`issue-content-version.patch` targets Paperclip `v2026.1214.0` at commit
`39ab339c76103f7731d7c6a9e81910985f3516a5`. This version was used for a restore
drill. Verify the deployed package and source revision separately before preparing a release.

The authenticated issue PATCH route accepts an optional `expectedIssueContent`
for updates containing only `title`, `description`, or both. Use the issue's
`updatedAt`, `statusVersion`, `title`, and `description` from the approved
revision. The server compares those fields again after locking the issue row and
returns HTTP 409 with `issue_content_version_changed` for a stale snapshot. The
native access checks and review workflow still apply. A guarded request is
refused if its normal path would reopen a closed workspace or change workflow
state before the content check. Clients must verify the
installed server build supports the precondition before sending it. The owner
signer, authorized reviewer, and transactional receipt belong to the verified
owner change integration.

From the pinned Paperclip source checkout, set `PATCH_FILE` to the absolute path
of `issue-content-version.patch` and check it before applying.

```sh
git apply --check "$PATCH_FILE"
git apply "$PATCH_FILE"
```

Run `node --test vm/mcp-owner-change/native/issue-content-version.test.mjs` from
the estate checkout with Git and Node.js 24 or later. The test extracts the
snapshot comparison from the overlay into a disposable directory.
Before deployment, exercise the native route against a test database to verify
authorized edits, permission denials, and a concurrent edit returning 409 without
changing the issue. Verify full workflow behavior before enabling the caller.

Undo the source patch with `git apply -R "$PATCH_FILE"` from the patched checkout.
Use the original deployment artifact to roll back a deployed build.

## Native title transaction prerequisite

`native-title-transaction.patch` applies after `issue-content-version.patch`
on the same pinned Paperclip source. It stages an internal title-only operation
with the existing title service. In the caller's transaction the service locks
the issue and run, compares the approved content, and records the title, audit
and run-scoped receipt together. It requires the current native run to own the
issue and its persisted source issue to match. Drift, a mismatched retry or a
title that would be normalized or redacted is refused.

Check and apply the second patch in the staged Paperclip checkout. Run the
existing PostgreSQL, title route and cap suites with the server's pinned
dependencies from the Paperclip repository root.

```sh
git apply --check "$NATIVE_TRANSACTION_PATCH"
git apply "$NATIVE_TRANSACTION_PATCH"
pnpm --filter @paperclipai/server exec vitest run src/__tests__/task-title-secrets-postgres.test.ts src/__tests__/task-title-routes.test.ts src/__tests__/cross-issue-influence-limit.test.ts
```

This prerequisite adds no callable operation. Keep it out of production until
the entry point verifies the signed approval, current native admission and
ESTOP within the write boundary. Grok bridge admission must join the same
transaction. The run-scoped receipt covers retries within that run. Recovery
across replacement runs requires protected durable receipt storage. The
description and review-close paths need their own acceptance.

Undo the second overlay with `git apply -R "$NATIVE_TRANSACTION_PATCH"`
before undoing the first overlay.
