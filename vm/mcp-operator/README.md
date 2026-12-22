# Operator tools for Josh's Claude connection

Josh, 22 Dec 2026, 18:22 AWST: "make it so you have full control to edit and control and paperclip tassk so nothing is
required for me to log in there".

State: written and tested against `@paperclipai/server` 2026.1207.0 and 2026.1214.0. **Not installed.**

## The gap

Claude's connection already creates, edits, reassigns, blocks and closes tasks. It could not:

| Missing | Added here |
| --- | --- |
| Find or cancel a stuck run (which also blocks closing and reassigning its task) | `paperclip_list_runs`, `paperclip_cancel_run` |
| Pause or resume an agent | `paperclip_pause_agent`, `paperclip_resume_agent` |
| Clear an agent's error | `paperclip_clear_agent_error` |

Closing a task that is waiting for review already works through a `CLOSE-REQUEST: cancelled` comment.

## Limits

- No new key. Calls go through Paperclip's own dispatcher as the signed-in person.
- Only connection ids listed in `/etc/paperclip/mcp-operator-connections` (one per line, `#` for notes) can use the tools.
  Other agents connected with the same person's sign-in cannot. A missing or unreadable file means off.
- ESTOP still blocks every call at the guard proxy. These tools cannot clear it.
- Approval decisions, clinical sign-off, budgets, keys and permissions are not included. A budget pause cannot be resumed.
- Every use is logged twice: Paperclip's activity log, and a `[mcp-operator]` line with the reason in the service journal.
- Paperclip records the action under Josh's name, because it is his connection. The journal line shows it came from Claude.

## Rule change needed first (Josh decides)

In ai-rules `hard-lines.md` and `core.md`, replace "Josh alone clears ESTOP or resumes agents." with:

> Josh alone clears ESTOP. An agent is resumed only when Josh names it in his chat, or by the agent undoing its own pause.

In `AGENT-CONTRACT.md`, replace "This never covers clearing ESTOP or resuming an agent; Josh does those himself." with:

> This never covers clearing ESTOP; Josh does that himself. It covers resuming an agent he names.

The tools cannot tell whether Josh named the agent. That part is a rule, backed by the logged reason. The operator door
(`docs/operator-door.md`) stays cancel and pause only.

## Install, with the next planned Paperclip restart

1. Copy this folder to `/opt/paperclip/patches/mcp-operator/`. Run `node ensure-mcp-operator-patch.mjs`, then again with `--check`.
2. Create the allow file, owned by root, mode 0644, with Claude's connection id. Confirm the Paperclip service user can read it.
3. After the restart, call `paperclip_list_runs`. Then cancel a run on a throwaway task, and pause and resume an idle agent Josh has named.
4. Confirm a connection that is not listed is refused.

Re-run step 1 after any Paperclip version change. If the code has changed, the patch refuses and leaves Paperclip as it was.

## Undo

Switch off at once, no restart: `sudo rm /etc/paperclip/mcp-operator-connections`.
Remove fully: `node ensure-mcp-operator-patch.mjs --undo`, then the next restart. A copy of the original is kept in
`/root/audit-fix-backups/mcp-operator/`.
