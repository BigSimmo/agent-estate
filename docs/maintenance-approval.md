# One-use Paperclip maintenance approval for JOSA-2309

_Last updated: 2026-12-31 by an agent. Last checked: 2027-01-01 by Claude (partly: live install)._

This is an offline candidate for the single-process 2026.1207.0 server. The existing
board endpoints are unchanged in authority. Never use a pending approval as proof
that the instance is drained.

## Build and verify

Run `node --test vm/worker/maintenance-grant.test.mjs` and then
`node vm/worker/stage-maintenance-grant.mjs <copy-of-instance-settings.js> <new-staging-directory>`.
The builder checks the deployed file digest and produces two sibling route files.
Run `node --check` on both. Review the generated diff against the original. The builder
does not install or restart anything.

Before installation an instance administrator must arrange the existing maintenance
hold through the authorised board route. Follow the cloud worker runbook. A server
restart loses the in-memory hold, so an independent upstream hold must cover that
restart. Back up the original route, configuration and any preexisting sibling.
Deploy only after review, approved identity configuration and test-instance verification
through the real proxy. Roll back the pair and configuration from that backup under
the same protections if checks fail. Never broaden proxy, key or session access.

Configure four non-secret identifiers on the server from verified owner records.
Use PAPERCLIP_DRAIN_OWNER (Josh's user ID), PAPERCLIP_DRAIN_COMPANY (company ID),
PAPERCLIP_DRAIN_AGENT (designated Codex agent ID) and PAPERCLIP_DRAIN_KEY_ID
(existing credential record ID only, never its value). Missing configuration disables
the routes. Require a native agent key associated with that responsible owner. Do
not substitute another agent or a board token. Verify the connection type before
activation. Other authentication types are deliberately unsupported.

## Operation after installation

1. Josh opens https://paperclip.joshsimpson.me/api/instance/maintenance-approval
   in his signed-in board admin session. Opening the page grants nothing. Check
   the displayed agent and revision, then approve one start or cancel unused approval.
2. Within five minutes the designated agent can POST to
   `/api/instance/maintenance-approval/activate` with the exact JSON body below.
   The server fixes the duration at 30 minutes. Every accepted attempt consumes
   the grant before starting, including audit failures. Never resend on timeout.
3. Read `GET /api/instance/maintenance-approval/status` with the same agent identity.
   Require HTTP 200, draining true, activeRuns zero and matching start and expiry.
   This only proves the board hold. Check all seats, sidecar, current work, emergency
   stop, rollback and time remaining separately per the runbook. Stop on uncertainty.
   The new endpoint grants no install, restart, extension or early stop permission.
   The board can still end a hold through its native controls. Otherwise it expires.

```json
{"scope":"JOSA-2309 / PR 627 / ea508881fc54a3603323d8ae05ef825a48038a74"}
```

## Offline staging and timing check

PR #627 is already installed. Do not reinstall it or use its approval for a different
revision. The #631 grant is fixed to that scope and a 30-minute duration. It cannot
bootstrap its own installation or cover a procedure that still needs 30 minutes
remaining after two checks. For the initial installation, coordinate a separate
board-admin window with enough margin for checks and rollback. A 60-minute window
is an example, not an approval or a schedule.

Use private copies of the installed route and task admission module. Do not commit
server files or receipts. Run from the repository root with Node 24.

    node vm/worker/maintenance-rehearsal.mjs prepare <instance-settings.js> <task-admission.js> <new-folder>
    node --test vm/worker/maintenance-grant.test.mjs vm/worker/maintenance-rehearsal.test.mjs

Set PAPERCLIP_REHEARSAL_INPUT to the directory containing both originals to run
the two additional tests. A skipped test is not a pass. The restart test seeds a
synthetic hold only in disposable child processes, with the delivery queue stubbed.
The bundle includes no admission module, startup hook, credentials or live action.
The manifest hashes must match a fresh read at installation. Preserve live ownership,
permissions and config separately. The rollback copy assumes no existing sibling
module. Stop and restage on drift. Verify a fresh server backup before touching files.

To check two observations collected by a trusted operator, use:

    node vm/worker/maintenance-rehearsal.mjs check <first.json> <last.json>

Each private JSON file has an at field (UTC epoch milliseconds), board (the
authenticated task-drain status object) and worker (the authenticated drain-readiness
object). Only use successful fresh reads with the same clock. The first must precede
the second by at least a minute, the last must be within 15 seconds, and at least 30
minutes must remain. These checks cannot authenticate the supplied data. A pass
does not prove a continuous independent hold, identity configuration, a safe release
window or readiness to deploy. Those checks remain mandatory above.

## Cold start regression test

With Node 24 and the same private PAPERCLIP_REHEARSAL_INPUT directory, run
`node --test vm/worker/maintenance-cold-start.test.mjs`. The parent retains a
synthetic deadline across child exits. Each child loads the original admission
module with only the notification dependency stubbed. The control confirms a
fresh process has no hold. The fixture checks expiry and rejects a missing
supervisor before startup or an invalid window. It never starts the server.
This test provides no live protection or authority to install a release.
