# F103 Paperclip intake proposal

JOSA-1524. This patch targets upstream Paperclip source commit
`89c6e38ad182962d6deb99f58580b822131316f2`. It has no database migration.
The estate's guard proxy forwards the dedicated endpoints through its existing
authentication and POST privacy/secret checks. The prototype assumes the
Paperclip upstream listener is reachable only through those enforced routes.

- `POST /api/companies/:companyId/plain-english-intake` accepts the UUID,
  project, title and description. It requires the existing signed agent JWT
  and retains the normal company and issue-create authorization. It creates
  a standalone private backlog issue with no assignees. The issue service
  checks the final values inside the transaction before inserting.
  The client sends the lowercase hexadecimal SHA-256 of the UTF-8 bytes of
  `JSON.stringify([title, description])` in `X-Paperclip-Intake-Digest`. Hash
  the canonical title and description after the CLI formatting and mention
  escaping. The native route recomputes the digest before creating and saves it
  in the existing issue origin fingerprint.
- The native `f103-intake:<request UUID>` idempotency key serializes creates.
  A repeat with the same actor, run, project and text returns the existing
  receipt only while its original private backlog state is intact. The origin
  UUID also prevents re-creation while the issue is retained after the native
  key expires. The ordinary issue path cannot claim the reserved key.
- `GET /api/companies/:companyId/plain-english-intake/:requestId?projectId=…`
  reuses authenticated company access and issue-read authorization and returns
  only receipt metadata, including the digest, with no title or description.
  It requires the same signed origin run and digest. Both the saved fingerprint
  and the persisted title and description must match it. Missing, inaccessible,
  changed or ambiguous state yields no receipt.

## Verification before activation

Run `git apply --check /path/to/f103-intake.patch` in a clean checkout of the
pinned source commit. Run the estate intent tests with `node --test
tools/intent/*.test.mjs`. Exercise the pinned server with synthetic fixtures
and a disposable database before using the route, including a conversation-bound
signed actor, rejected payloads, duplicate and concurrently submitted UUIDs,
receipt lookups under a different actor and the legacy server path. Verify that
the guard screens both endpoints and that no caller can reach the upstream
listener directly. Verify the target Package and gate revision before adapting
this prototype to any installed server. The named source pin has no verified
deployed-package equivalence.

The CLI can identify an exact intake row while that row still exists and the
original signed run can authenticate. It leaves other outcomes unconfirmed
and never automatically repeats a write.
