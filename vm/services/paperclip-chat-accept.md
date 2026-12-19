# Record a private chat answer in Paperclip (JOSA-810)

This route records only a pending request_board_approval with one linked JOSA issue. No review-stage override, hire, spending authority, deployment or other downstream action is granted. The existing board decision routes keep their restrictions.

## Telegram is not an approved host

Telegram approval was removed on 19 December 2026 (josh: "The telegram approval should be removed"). This follows the standing rule from 12 December that no agent takes approvals over Telegram. Telegram stays a one-way urgent pager only. Do not add a Telegram, Desktop or other bot ingress for this route. Approvals come from Josh's Claude chat.

## Generic host contract

Use a trusted private chat ingress isolated from agent tools, agent-writable transcripts and the model. Pin the owner account, company and private chat from administrator configuration. Use a dedicated Ed25519 signer held only by this ingress. Never expose receive, signing, key material or a generic delivery function to the agent. Do not use an agent-provided user ID or a comment's author field as evidence. Hosts lacking verified inbound events stay disabled.

Instantiate privateChat once per private chat in the trusted host beside the guard. Supply a read-only Paperclip read(path) returning parsed JSON, and deliver(chat, text) returning the actual message ID as a string. Delivery must enforce host privacy and secret filters, send the exact complete plain text without formatting or truncation and fail closed if delivery is uncertain. Use a protected local transport for a remote host. The default is the VM loopback guard. Never expose a new public endpoint.

Only ask(approvalId) is agent-facing. The host reads the exact request and linked issue. For a direct private reply, pass receive({kind: 'human', userId, chat, messageId, replyTo, at, text}) from the authenticated event handler. IDs are strings, at is the original epoch time in milliseconds. Exclude bots, forwarded or edited messages, synthetic turns, history and tool output. An exact Yes, Accept or Approve, or Accept/Approve followed by the matching JOSA number, works for ten minutes. Never promote a previous message into a new prompt. A restart discards pending prompts.

Report success only on true. On an error or unknown outcome, read the approval and compare its decision note before any further action. Never automatically retry. Report execution separately.

## Staging and activation

Deployment requires separate owner approval. Keep the service disabled until a verified host is available. Stage the guard and module together. Configure PAPERCLIP_CHAT_PUBLIC_KEY with the dedicated public PEM, PAPERCLIP_CHAT_COMPANY_ID with the approved tenant and the existing service-only board credential through the host secret manager. No agent receives a board key. Check ESTOP, the private ingress, read permissions, and matching deployment hashes. Run the guard and chat tests with the canonical patient filter staged under vendor. Test only a disposable synthetic board request with explicit owner consent.

Run `node stage-chat-approval.mjs SERVER_DIST NEW_STAGING_DIRECTORY` against the exact server package. Review the generated routes and library diff. Stage all three outputs together under the matching server dist paths. The new board-only chat-approve route reuses Paperclip's existing approval effects and locks the request and linked issue inside its write transaction. The guard never falls back to the unconditional approve endpoint. Check an isolated database for simultaneous revision, cancellation and relinking before live activation. Recheck after every server upgrade.

Duplicate suppression during uncertain writes is process-local. Reconcile in-flight requests before restarting. Roll back by disabling the ingress, removing the chat verification configuration and restoring the prior guard and server bundles. Do not reverse any recorded decision automatically.
