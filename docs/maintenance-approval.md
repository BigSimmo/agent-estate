# One-use Paperclip maintenance approval for JOSA-2309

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
