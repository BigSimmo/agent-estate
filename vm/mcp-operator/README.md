# Operator tools for Josh's Claude connection
For separate worker viewer and maintenance connections, see [Worker access](WORKER.md). These roles do not require legacy operator access.

Josh, 22 Dec 2026, 18:22 AWST: "make it so you have full control to edit and control and paperclip tassk so nothing is
required for me to log in there".

State: written and tested against `@paperclipai/server` 2026.1207.0 and 2026.1214.0. **Not installed.**
`paperclip_cancel_task` was added on 23 Dec 2026 (Josh, 22 Dec, 23:58 AWST: "make it so paperclip to cancel or remove jobs
even when busy") and is tested against a stand-in, not a live server. It is not installed yet.

## The gap

Claude's connection already creates, edits, reassigns, blocks and closes tasks. It could not:

| Missing | Added here |
| --- | --- |
| Find or cancel a stuck run (which also blocks closing and reassigning its task) | `paperclip_list_runs`, `paperclip_cancel_run` |
| Cancel a task while an agent is working on it, in one step | `paperclip_cancel_task` |
| Pause or resume an agent | `paperclip_pause_agent`, `paperclip_resume_agent` |
| Clear an agent's error | `paperclip_clear_agent_error` |
| See whether the server's services are running, and their recent log lines | `paperclip_service_status`, `paperclip_service_logs` |

Closing a task that is waiting for review already works through a `CLOSE-REQUEST: cancelled` comment.

## Limits

- No new key. Calls go through Paperclip's own dispatcher as the signed-in person.
- Off unless `/etc/paperclip/mcp-operator-connections` lists the connection. The file must belong to root and be writable
  by root only. Missing, unreadable or doubtful means off. One connection per line, `#` for notes:

  ```
  <connection id>            # list and cancel runs, cancel a busy task, pause agents, clear an agent's error, read service status and logs
  <connection id> resume     # the same, and resume agents
  ```

- To any other connection, including another agent using the same person's sign-in, the tools do not exist: they are not
  listed or found by search, and a call is refused before Paperclip looks up any stored result.
- ESTOP: the guard proxy blocks these calls, and each tool reads the ESTOP marker again just before its change. If it cannot
  tell, it treats ESTOP as on. The tools cannot clear it.
- Resume works only on an ordinary (`manual`) pause. A budget, setup, company or unknown hold is refused, and Paperclip keeps
  budget and company holds itself, inside its own locked update.
- Service status and logs are read only: no restart, stop, enable or undo. Only the services listed in
  `operator-capabilities.js`, at most 100 lines (40 by default), each cut at 500 characters. They work during an ESTOP.
- Every value passes `/opt/paperclip/services/paperclip-phi.mjs` (the patient filter and secret check). A line that fails,
  or looks like a sign-in token, is withheld whole; a name and number spread over lines withholds them all. If the filter
  cannot load, nothing is shown. A name on its own is not treated as patient detail by the filter.
- **Logs may be refused after install.** `journalctl` needs the Paperclip service user to be able to read the system
  journal. This patch adds no group or permission. Do not add `systemd-journal` to that user without a separate decision:
  every process it runs, agents included, could then read all journals unfiltered. Status needs no extra permission.
- `paperclip_cancel_task` stops the task's own runs, then unassigns and cancels it. It never deletes, never closes a task
  waiting for review, and never stops a run that names another task anywhere in its record. If it gets only part of the way,
  the answer lists the runs it stopped, any stop Paperclip did not confirm, and the task's status now, or says that is
  unknown. One gap is left: a run that sends its task to review at the very moment it is stopped is still stopped; the
  review stays open and the answer says so. It returns the previous status and assignee; putting those back undoes the
  close, but not the stopped work. Paperclip stops its own side only: a remote worker may still finish what it started.
- Approval decisions, clinical sign-off, budgets, keys and permissions are not included.
- Before each change, write who asked, what and why on a Paperclip task, and pass its id as `recordTaskId`. The tool checks
  that the task is in the same company, not what it says. Free text is never logged or returned.
- Every change is logged in Paperclip's activity log and in the service journal: `[mcp-operator] attempt`, then `done`,
  `refused` or `unknown`. Paperclip records the action under Josh's name, because it is his connection. The journal line
  shows it came from Claude.

**What the tools cannot check.** They cannot tell whether Josh asked for a resume: nothing Paperclip receives proves that.
That is a rule, in ai-rules `AGENT-CONTRACT.md`: an agent is resumed only on Josh's explicit instruction, in his own chat, to
resume that named agent, even if the same agent paused it. So `resume` is a separate word in the allow file: adding it is a
deliberate act by root, backed by Josh's recorded yes (his card, 22 Dec 2026, 18:33 AWST: "Yes, change the rule and
install"), and removing it leaves the other tools on. A pause made by the hub's individual stop also looks like an ordinary
one, so check the hub before resuming.

Do not switch `resume` on until that rule (ai-rules PR 789) is merged. The operator door (`docs/operator-door.md`) stays
cancel and pause only.

## Install, with the next planned Paperclip restart

1. Copy this folder to `/opt/paperclip/patches/mcp-operator/`. As root, run `node ensure-mcp-operator-patch.mjs`, then again with
   `--check`. It loads the whole changed server in a separate process, as the service user, before it publishes anything. If
   that fails it changes nothing, and if publishing fails it puts every file back.
2. Create the allow file as root, mode 0644. Confirm the Paperclip service user can read it, and can read
   `/var/lib/paperclip-control/ESTOP`'s folder: `sudo -u paperclip stat /var/lib/paperclip-control`. If it cannot, every change is refused.
3. After the restart, call `paperclip_list_runs`. Then cancel a run on a throwaway task, and resume an agent Josh has named.
4. Confirm that a connection that is not listed cannot see or call the tools.

**Adding `paperclip_cancel_task` to an installed `cc1b360`:** the installer replaces only `operator-capabilities.js` and keeps no
backup of it, so copy the old `/opt/paperclip/patches/mcp-operator/` folder first. Install it only once the six old runs from
JOSA-1707 are settled. To undo just this tool, run the installer from the old folder. Both ways need a planned restart.

Re-run step 1 after any Paperclip version change. If the code has changed, the patch refuses and leaves Paperclip as it was.

## Undo

Switch off at once, no restart: `sudo rm /etc/paperclip/mcp-operator-connections`, or remove the word `resume`.
Remove fully: `node ensure-mcp-operator-patch.mjs --undo`, then the next restart. Copies of the originals are kept in
`/root/audit-fix-backups/mcp-operator/`.
