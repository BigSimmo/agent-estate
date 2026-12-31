# Paperclip management connector · JOSA-640

_Last updated: 2026-12-18 by Cursor. Last checked: 2027-01-01 by Claude (partly: live version)._

Review-only source overlay for paperclipai/paperclip at db509c1eea9692c4d0cec39ee91db05b2ac685d7.
The deployed VM version has not been established. This folder does not change the running server or the PC bridge.

## Operator workflow

Start with paperclip_connection, copy its company ID and select an agent from paperclip_list_agents.
Use paperclip_agent_health with companyId and agentId. Set provider to dot or grok only for a matching Runner. Omit provider for a local process. A paused process stays paused.
Health returns the selected agent's status, the caller's grant flags, three reported permissions and operator links. Null means unreported. The authenticated board decides effective access.
Use the Permissions tab to review or change authority. Never infer that an OAuth configure grant permits every change.

For Dot, preserve an existing connected binding. If the subscription expired, the paired Dot must renew its subscription and complete its event check. Pending tests should finish before another is requested. A verified wake does not prove a completed assignment.
For an absent binding, the owner opens Runtime and selects Pair Dot. Enter the one-use code in the connection page only. Do not include codes in chat, tasks, tool outputs or test fixtures. An existing pending pairing must be resolved by the operator. Do not automatically replace it.
For failed authorisation use the indicated connection settings. OAuth refresh remains with the client. Reconnect only the affected account. One transient read retry is allowed for 502, 503 and 504. No automatic login, expiry bypass or polling loop is included.

Use paperclip_reset_failed_session only after confirming the failed agent, exact task session key, recovery authority and impact on saved session context. It requires paperclip:configure and a unique requestId. The server rechecks its own access rules. It clears the named session on a ready agent in error, permitting a fresh session on the next authorised run. It cannot restart a service or dispatch work. A read and subsequent reset are not an atomic lock. Use a quiet maintenance window.
If the reset response is lost, the next health read can pass the same requestId. A stored receipt says it already landed, and that same request is not sent again. A different requestId still resets.
The mutation cannot restore the prior conversation. Do not run it as a connectivity test.

## Rehearsal

Use an isolated checkout of the pinned upstream commit. Run from that checkout with OVERLAY pointing to this directory and Node 24.

    git apply --check "$OVERLAY/management.patch"
    git apply "$OVERLAY/management.patch"
    cp "$OVERLAY/management.test.mjs" server/src/services/public-mcp/
    node --test server/src/services/public-mcp/management.test.mjs
    git apply --check -R "$OVERLAY/management.patch"

The tests use synthetic route responses and cover the core functions. In this repository, `node --test vm/mcp-management/management-portable.test.mjs` extracts that core from the patch and runs the same tests without an upstream checkout. Before any release, run the upstream workspace type check and public MCP tests with installed dependencies. Confirm that the deployed build and authorisation middleware match. Test discovery, a viewer rejection, wrong company, a paused seat, permission redaction, repeated request IDs and a disposable failed task in staging. No real user session is a test target.
An authorised operator can revert the source overlay with git apply -R in the same clean source checkout. Restore the previous approved build if already installed. This does not undo a session reset.
