# Paperclip worker access over MCP

This extension uses the existing Paperclip public MCP endpoint and board identity. It requires a server installation. No access is granted by merging it. The tests use a stand-in server and simulated systemd.

## Choose a connection

Use a separate Paperclip connection with read scope for everyday viewing. Give a second connection configure scope only when it needs actions. These roles restrict the added operator tools. Paperclip's existing task tools keep their native OAuth scopes.

Add one line per connection to the root-owned allow file described in README.md. Replace the placeholders with the IDs returned by paperclip_connection. Never give both roles to one ID. The first matching line wins.

```text
<viewer-connection-id> read
<maintenance-connection-id> action
```

| Operator tool | read | action |
| --- | --- | --- |
| paperclip_list_runs | yes | yes |
| paperclip_service_status | yes | yes |
| paperclip_worker_state | file digest and local stop | also approved job and unit state |
| paperclip_worker_job | hidden | approved job only |
| Logs, cancellation, pause, resume, clear error | hidden | hidden |

For an older installation that exposes only list runs, cancel run, pause agent, resume agent and clear agent error, verify that tool list through the existing connection before deployment. Back up its allow file and verify an intake hold that survives a Paperclip restart. After draining, stop Paperclip and atomically set that connection's entry to `<connection-id> resume-limited`, preserving the file owner and mode. Install the reviewed patch before starting Paperclip again.

Before reopening intake, verify those five tools on the existing connection and confirm that it cannot discover or call service status, logs, busy-task cancellation or worker tools. Use a separate `read` connection for worker checks. If verification fails, stop Paperclip while the hold is still in effect. Restore both the previous server patch and the original allow file before starting Paperclip again. Check the original tool list again before reopening intake.

Legacy bare and resume entries keep their existing permissions. They cannot submit worker jobs. Removing a line revokes that role on the next call. This does not cancel a job already accepted by systemd.

## Install and verify

1. At a planned maintenance window, back up the existing patch directory, server files and allow file. Follow the installer and version checks in README.md. Keep the previous patch available for rollback. Add only a viewer initially. Restart Paperclip after the server patch passes its load check.
2. Refresh the MCP tool list. Verify all three reads through the viewer, verify that job submission is hidden through direct and wrapped calls, and check that an unlisted connection sees none of the extension. Compare the installed file digest to the intended release. A digest alone cannot prove the running process was restarted.
3. Enable the action role only after the VM operator has provisioned a reviewed job and verified the production window is open. Test a verify job before enabling a change. No systemd permissions, host scripts or production windows are created by this patch.
4. To revoke access, remove the connection entries and the ticket. To revert the code, restore the prior patch and reinstall it or use the documented --undo for a first installation. Restart at a safe point and check discovery again.

## Host job contract

The VM operator stages one immutable, root-owned systemd oneshot unit per approval. Use RemainAfterExit=yes. The unit name includes the approved operation, full commit and unique request UUID.

```text
paperclip-worker-<operation>-<commit>-<requestId>.service
```

Allow the service account to start only that exact reviewed unit. Do not grant general systemctl, sudo, shell or arbitrary unit access. The unit must independently check the production window, expiry, emergency stop, admission and drain state at execution, consume the approval once and enforce the exact artifact digest. Never reuse a job ID. For deploy, take a backup and provide a one-step restore before restarting the idle worker. For rollback, restore the approved backup. For verify, leave services untouched. Use the cloud worker runbook for telemetry and both routing probes. If no safe host job exists, leave actions disabled.

The operator publishes /etc/paperclip/mcp-worker-job.json atomically in a root-controlled directory, readable by the service and writable only by root. Use UTC epoch milliseconds for from and until, at most 15 minutes apart. This illustrative ticket is expired.

```json
{
  "companyId": "00000000-0000-4000-8000-000000000001",
  "connectionId": "00000000-0000-4000-8000-000000000002",
  "recordTaskId": "00000000-0000-4000-8000-000000000003",
  "requestId": "00000000-0000-4000-8000-000000000004",
  "operation": "verify",
  "commit": "7ead6be240c4d9d4f15bba661d1ff626fa7a0814",
  "from": 1700000000000,
  "until": 1700000300000
}
```

Call paperclip_worker_state with companyId. Check the ticket against the intended change and record. Submit paperclip_worker_job with companyId and the exact operation, commit, recordTaskId and requestId from the ticket. The only operation names are deploy, rollback and verify. A submission receipt confirms only systemd accepted a request. Do not invent a fresh UUID on timeout. Check the host journal, unit state, service health, recent cloud polls and proof on both probe tasks. Record the verified deployment as described in docs/record-deploy.md.

## Local checks

Run `node --test ensure-mcp-operator-patch.test.mjs` with Node 24. The suite checks installation and rollback with fixtures, operator visibility, revocation, replay, company matching, expiry and emergency stops. It does not install into a running service.
