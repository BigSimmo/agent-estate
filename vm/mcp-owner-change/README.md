# Verified owner approvals for Paperclip changes

Josh can approve one exact Paperclip change in any supported agent chat. The agent carries that approval through as the existing signed v2 owner-approval record. Paperclip verifies the record on the server and applies the change through the normal workflow. Josh does not need to repeat the decision on the board.

This folder is the reviewable source. The connector patch is **not installed**. This pull request does **not** change live JOSA-2090.

## What was blocked

Live JOSA-2090 is still `blocked`. Its execution review stage has no decision, there is no linked approval card, and the Paperclip connector returns `MCP_REVIEW_REQUIRED` for a status change. The independent review of agent-estate PR 519 is already complete and that PR has merged. The failed run and its history stay as they are.

JOSA-993 is the existing cross-channel approval task. The signed record, verifier and channel intake already exist (`ai-rules` `approval-records.md`, `pc/adapters/owner-approval.mjs`). What was missing is a Paperclip path that accepts that record for one bound issue change.

## How the path works

1. The agent reads the issue and shows Josh the exact change: issue, action, proposed fields, issue version (`updatedAt`), authorised executor, request id and expiry.
2. Josh types consent in that agent's chat. Only a typed v2 record counts. A card tap, a copied quote, or an unsigned comment does not.
3. The record is bound to:
   - target = the issue identifier
   - step = `paperclip-change.<action>.<executor>.<intent-sha256>`
   - The intent includes the request id, company and issue ids, content, status and workflow snapshot, both issue version fields and the exact proposed fields. Timestamp-only approval records must be reissued.
4. Paperclip verifies the record with `verifyOwnerApprovalV2` (public key only), then checks ESTOP, the current issue version, the authorised executor, and every proposed field, before changing anything.
5. A terminal status (`done` or `cancelled`) uses the same review checks and execution-stage completion, whether the action is `close-done` or an edit. Review stays required when a review stage exists, even if `reviewPending` is already false. An owner approval may accept an already completed review. It cannot invent missing review evidence, clear ESTOP, resume an agent, or set a task to `in_progress`. A refused edit leaves the issue, version, audit trail and receipt unchanged.
6. A retry with the same company, exact `requestId`, signed record and other arguments returns the stored result. A lost response or a duplicate submit does not change the issue twice and does not wake the failed run.
7. The audit comment records who approved (`josh`), who executed (the agent channel), the record id, the action and the outcome.

Supported executors are the agents already named by the v2 verifier: `hermes-local`, `hermes-cloud`, `openclaw-local`, `openclaw-cloud`, `codex`, `claude-cli`, `dot`, `grok-bot`, `antigravity`.

## Connector patch (not installed)

The Paperclip MCP connector source lives in `paperclipai/paperclip` under `server/src/services/public-mcp/` and is installed on the VM as `@paperclipai/server`. This repository keeps uninstalled patches against that package, the same way as `vm/mcp-operator/`.

- `owner-change-capabilities.js` adds one operation: `paperclip_apply_verified_owner_change`.
- `ensure-mcp-owner-change-patch.mjs` copies that operation, `verified-change.mjs` and the existing `owner-approval.mjs` verifier into the installed server, then adds the operation to the public capability list.
- No new key. The operation loads the existing public-key file named by `OWNER_APPROVAL_PUBKEYS_PATH`.
- ESTOP is read from `/var/lib/paperclip-control/ESTOP`. An unreadable marker is treated as on.
- An authorised executor may submit the signed record, including from an agent connection. The connector routes list only this operation for agent connections; every other public tool stays hidden. An agent connection must name a supported channel, and that channel must match the executor bound in the signed record. An unnamed or unauthorised executor is refused. The executor stays visible in the audit.
- The live write uses Paperclip's normal issue PATCH: title, description and status, plus the review-stage decision comment in the same request when an owner approval accepts completed review evidence. A status-only PATCH while a review is pending is the original `MCP_REVIEW_REQUIRED` failure and is not used. The audit comment records who approved, who executed, the record id, the request id, the original argument binding, and a snapshot of the committed result. The receipt is stored as a task document keyed by the request id, so a restart or lost response returns the stored result and does not apply the change twice. Recovery uses that snapshot and binding; it does not rebuild the result from a later issue state, and a retry with different arguments is refused. The failed run is not woken.
- Live reads load the issue, its comments and its documents. Review evidence is taken from those records when present. An owner-change audit comment is not treated as review evidence. If a close needs review evidence and none can be found, the close is refused. Evidence is not invented.

Do not run the installer from this pull request.

## Tests

```sh
node --test vm/mcp-owner-change/verified-change.test.mjs
node --test vm/mcp-owner-change/ensure-mcp-owner-change-patch.test.mjs
```

The suites use an isolated board and a stand-in of the installed connector. They do not call live Paperclip.

## Rollout prerequisites

Keep this release off the VM until the exact installed Paperclip build has a tested server-side contract for the following.

- Compare the full approved issue revision in the same transaction as the write. Current upstream Paperclip reserves expectedStatusVersion for status-only backlog-to-todo promotions. Verify the installed version separately.
- Verify the reviewer, review target and exact stage using authoritative evidence. An issue comment or document may link to the evidence.
- Bind the signed executor to the authenticated Paperclip principal. Store an idempotency result in server-owned state that commits with the issue change.

Use the existing VM operator and an approved maintenance window after independent review of the corrected revision. Stage the exact repository tree, including pc/adapters/owner-approval.mjs, so the installer can load the verifier. The apply command records the original connector and routes and the full set of installed files under PAPERCLIP_PATCH_BACKUP_DIR. Apply and undo are serialized per runtime. Apply stops if any added path already exists or if staging cannot preserve the existing ownership and permissions. Verify the existing public-key configuration, apply the exact reviewed package, run --check and restart in the approved window.

Verify one approved edit and close on an isolated fixture with a real signed approval and a read-back receipt. JOSA-2090 then requires fresh typed approval bound to its current issue version and a native execution review decision. Preserve the failed run.

## One-step rollback

Run node ensure-mcp-owner-change-patch.mjs --undo then restart Paperclip in the maintenance window. Undo uses the complete install record, restores both entry points and removes only the three files the install added. It validates the staged originals and then loads the restored app, so a failure in the installed connector does not block rollback. If the record is missing or a managed file changed after install, reconcile the original release backup before editing anything. A successful undo archives its install record. Restore any fixture issue from its recorded before values.

## Operator instructions

- Ask in the originating chat. Show the exact ask text from `askForOwnerChange`.
- Accept only Josh's typed yes from his verified owner identity.
- After the patch is installed in a later maintenance window, the authorised executor submits the signed record with `paperclip_apply_verified_owner_change`, using the same issue, action, change, version and executor that were shown. Agent connections can call this one operation.
- If the connector still returns MCP_REVIEW_REQUIRED, the native review stage did not clear. Do not retry by rewriting the issue another way.
- Never set a Paperclip task to `in_progress` from this path.
- Never wake or rerun the failed JOSA-2090 execution.
- Leave live JOSA-2090 unchanged until the gates above have passed.
