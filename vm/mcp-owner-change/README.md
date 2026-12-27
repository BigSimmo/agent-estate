# Verified owner approvals for Paperclip changes

Josh can approve one exact Paperclip change in any supported agent chat. The agent carries that approval through as the existing signed v2 owner-approval record. Paperclip verifies the record on the server and applies the change through the normal workflow. Josh does not need to repeat the decision on the board.

This folder is the reviewable source. It does **not** install itself, and this pull request does **not** change live JOSA-2090.

## What was blocked

Live JOSA-2090 is still `blocked`. Its execution review stage has no decision, there is no linked approval card, and the Paperclip connector returns `MCP_REVIEW_REQUIRED` for a status change. The independent review of agent-estate PR 519 is already complete and that PR has merged. The failed run and its history stay as they are.

JOSA-993 is the existing cross-channel approval task. The signed record, verifier and channel intake already exist (`ai-rules` `approval-records.md`, `pc/adapters/owner-approval.mjs`). What was missing is a Paperclip path that accepts that record for one bound issue change.

## How the path works

1. The agent reads the issue and shows Josh the exact change: issue, action, proposed fields, issue version (`updatedAt`), authorised executor and expiry.
2. Josh types consent in that agent's chat. Only a typed v2 record counts. A card tap, a copied quote, or an unsigned comment does not.
3. The record is bound to:
   - target = the issue identifier
   - step = `paperclip-change.<action>.<version>.<executor>.<change-sha256>`
4. Paperclip verifies the record with `verifyOwnerApprovalV2` (public key only), then checks ESTOP, the current issue version, the authorised executor, and every proposed field, before changing anything.
5. A terminal status (`done` or `cancelled`) uses the same review checks and execution-stage completion, whether the action is `close-done` or an edit. An owner approval may accept an already completed review. It cannot invent missing review evidence, clear ESTOP, resume an agent, or set a task to `in_progress`. A refused edit leaves the issue, version, audit trail and receipt unchanged.
6. The same `requestId` returns the stored result. A lost response or a duplicate submit does not change the issue twice and does not wake the failed run.
7. The audit comment records who approved (`josh`), who executed (the agent channel), the record id, the action and the outcome.

Supported executors are the agents already named by the v2 verifier: `hermes-local`, `hermes-cloud`, `openclaw-local`, `openclaw-cloud`, `codex`, `claude-cli`, `dot`, `grok-bot`, `antigravity`.

## Tests

```sh
node --test vm/mcp-owner-change/verified-change.test.mjs
```

The suite uses an isolated board. It does not call live Paperclip.

## Where the live connector lives

The Paperclip MCP connector source is not in this repository. It lives in `paperclipai/paperclip` under `server/src/services/public-mcp/` and is installed on the VM as `@paperclipai/server`. This repository only holds patches against that installed package, such as `vm/mcp-operator/`. This pull request does not add a connector operation, installer, or VM change. Wiring `applyVerifiedOwnerChange` into the live connector is a later step in that upstream package, after review.

## Rollout (later, after review)

Do this only after the required reviews, and only in a maintenance window. Do not apply it from this pull request.

1. Keep a backup of the current Paperclip MCP connector files.
2. Add a connector operation that calls `applyVerifiedOwnerChange` after loading the existing public-key file (`OWNER_APPROVAL_PUBKEYS_PATH`). Create no new key.
3. Restart Paperclip in the maintenance window.
4. On a throwaway fixture issue, run one approved edit and one approved close. Confirm the audit receipt.
5. Only then, and only with a fresh typed approval bound to the live issue version, apply the close to live JOSA-2090. Read back status, the review decision, the audit receipt, and the preserved failed run.

## One-step rollback

Remove the new connector operation and restore the backed-up MCP files, then restart Paperclip. Existing signed records stay unused. Live JOSA-2090 stays as it was if the live close has not been applied. If a throwaway fixture issue was changed, restore that issue from its recorded `before` audit fields.

## Operator instructions

- Ask in the originating chat. Show the exact ask text from `askForOwnerChange`.
- Accept only Josh's typed yes from his verified owner identity.
- Submit the signed record with the same issue, action, change, version and executor that were shown.
- If the connector still returns `MCP_REVIEW_REQUIRED`, the new path is not installed. Do not retry by rewriting the issue another way.
- Never set a Paperclip task to `in_progress` from this path.
- Never wake or rerun the failed JOSA-2090 execution.
- Leave live JOSA-2090 unchanged until the gates above have passed.
