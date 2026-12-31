# Install kit: agent-estate 622, 647, 681 and 694 on the Paperclip server

_State when built, 1 Jan 2027: B is live. A waits for josh's signed-in preview test. C, D and E are not installed, and D and E must wait for PR 694 to be reviewed and merged._

`install.sh` changes the **live** files by patch, so live-only fixes stay. If any file doesn't fit exactly, that whole group stops and nothing is written. It never restarts a service. Source: `review-base` at `823b0a40`, and PR 694 at `fa8cfabc94bf70988f72ee0d8aee719cbbc64841`.

josh, 31 Dec 2026, 10:03 pm Perth: "I approve merging and installing ... agent-estate PRs 647, 622 and 538" (recorded on each PR; 681 is 538 without its old commits).

| Group | PR | Files, in writing order |
| --- | --- | --- |
| A | 622 | in `/opt/paperclip/services/`: `paperclip-` ops-common, recovery-guards, review-handover, friction-recover, proof-close, blocked-sort, sweeper, guard-proxy (`.mjs`) |
| B | 647 | `/opt/paperclip/worker/adapters/dispatch-cloud.mjs`, `/opt/paperclip/patches/mcp-operator/operator-capabilities.js`, `/opt/paperclip/services/paperclip-guard-proxy.mjs` |
| C | 681 | in `/opt/paperclip/worker/`: `hub-checkin.mjs`, `paperclip-cloud-worker.mjs`, `fetch-cloud-secrets.sh` |
| D | 647 and 694 | in `/opt/paperclip/worker/adapters/`: `paperclip-run-helper.mjs`, `owner-approval.mjs`, `hermes-cloud-evidence.mjs`, `run-hermes-cloud.mjs`, `run-openclaw.mjs` |
| E | 694 | `/opt/paperclip/services/paperclip-owner-approval-v2.mjs` |

## C: 681 only
- **681 doesn't need the earlier start gate (`0148ac16`), so C leaves it out.** No `start-gate.sh`, and the service file isn't touched: its restart and limit settings stay as they are. 681's one edit there only lengthened a wait that the gate had added.
- The key script changes only from the exact version read on the server on 1 Jan 2027 (`9aae45b19416`).
- Each 1Password read now stops after 20 seconds. After a temporary 1Password error, the worker may reuse a key it fetched in the last day, and 681's own code then sends one Telegram message saying so.
- The service keeps its default start limit of about 90 seconds, so several slow reads in a row can still end a start. It then tries again, as now.

## D and E: typed approvals that last longer than 2 hours
- **D, cloud jobs.** An approval stays good until it is used or the task changes: its title, its description, or any document, attachment or deliverable added, edited, restored or removed. Changes count from josh's yes or the comment that carried it, whichever is earlier. A task made after the yes needs a new yes. If the task's history can't be read in full, the approval is refused. The two job starters now read that history; the live ones don't, which is why the first D would have refused every typed approval. `paperclip-run-helper.mjs` gains one function they need.
- **E, signed closes.** The same rule, documents included, for the server's signed close approvals.
- **Install E only together with A, so both share one guard proxy restart. That restart needs josh's yes.** `apply A`, then `apply E`, then restart once.
- An agent's comment or status change doesn't cancel an approval. A comment with a file attached does.
- When OpenClaw uses an approval it saves a small record on the task as a document. That cancels any other unused approval on the same task.
- D also carries 647's rule that josh's tap on the card asking about that task counts, as merged.

**Independent:** no group's files need another's, and any order gives the same files. Finish one group's checks before the next, except A and E, which go in together. If B goes in before A, `undo B` refuses once A is in, so undo A first.

## Before any group
- Emergency stop clear: `curl -s https://edge.joshsimpson.me/api/estop/state`. Stopped or unreadable: wait. (`apply` also refuses if the server's own stop file is there.)
- No other install, backup or database copy running. Outside 8:30 pm to 3:30 am Perth, unless josh has lifted that hold for this work.
- A, B and E: no agent answer in progress, because the guard proxy restarts and drops open connections.
- A: `apply` takes the sweeps' shared lock, waits up to 3 minutes for a sweep to end, and any sweep due meanwhile is skipped.
- C: no cloud job running. This must print nothing: `pgrep -P "$(systemctl show -p MainPID --value paperclip-cloud-worker)"`

Copy this folder to the server, for example `/root/kit-622-647-681`, and `cd` into it.

## Install one group (A shown)
```
sudo bash install.sh check A     # writes nothing; read every line
sudo bash install.sh apply A
```
`check` also loads the changed files together in a private temporary copy, which catches a missing import. The backup, with a manifest of hashes, goes to `/root/audit-fix-backups/kit-622-647-681/`.

Then the restart it prints:
- A, B and E: `sudo systemctl restart paperclip-guard-proxy` (once for A and E together)
- D: none; each cloud job reads these files when it starts
- C: `sudo systemctl restart paperclip-cloud-worker` (this reads every worker key from 1Password once, so don't repeat it)

## Undo, one step
```
sudo bash install.sh undo A
```
Then the same restart. Undo refuses if a file changed after the install. A and B share the guard proxy, so undo them newest first.

## Live checks
**A, before:** `check A` confirms the installed Paperclip has `POST /tree-control/preview`. Then prove it answers: with a signed-in board connection, send `{"mode":"cancel"}` to `/api/issues/<a harmless test task>/tree-control/preview`. It must return 200 with an `issues` list. It cancels nothing; it only adds an activity line. If not, don't install A: whole-tree cancels would all be refused.

**B, before:** `check B` prints only the shape of each dispatch key's expiry (for example `string 9999-99-99T99:99:99Z: accepted`), never the date, key or key name. It refuses if a sender that works today would lose its last key. Written dates count from this change on.

**A, B and E, after the restart:**
1. `node /opt/paperclip/scripts/check-signin-passes.mjs` (or `vm/scripts/` in a checkout). All `PASS`. Exit 1: undo at once. Exit 2: the stop is on, so don't undo; rerun when josh clears it.
2. Within a few hours the Paperclip log shows `POST /mcp/oauth/token 200`.
3. A: the next normal sweep ends without errors. B: one harmless Hermes Cloud task finishes.

**D:** one harmless OpenClaw Cloud task and one harmless Hermes Cloud task finish.

**C, after the restart:** `systemctl show -p NRestarts paperclip-cloud-worker` stays at 0.

**C, names only.** While a harmless cloud task runs, once before installing and once after:
```
for p in $(pgrep -P "$(systemctl show -p MainPID --value paperclip-cloud-worker)"); do
  sudo cat /proc/$p/environ | cut -z -d= -f1 | tr '\0' '\n' | grep '^PAPERCLIP_'; done | sort -u > /root/names-before.txt   # then names-after.txt
comm -23 /root/names-before.txt /root/names-after.txt
```
Use the same kind of task both times. A missing name the job needs: undo C. In the repo, the lease service already allows the same names, so none should go. Also check `systemctl is-active paperclip-cloud-worker` and one completed cloud task.

## Read this
- **Guard proxy timing (B).** The live proxy has a live-only rule: 20 seconds for reads, 10 for other lookups. 647 sets 20 for all, on the same line. The kit has a second patch for exactly that live text, and `check B` prints a note when it uses it. After A and B, the proxy equals the merged file (`a5c0647466ae`).
- **`operator-capabilities.js`.** The live copy of 31 Dec, 5:15 pm already has 647's fix, so the kit leaves it alone. If the live file has since become the repo's older version, the kit patches it; it then takes effect only after `ensure-mcp-operator-patch.mjs` and a planned Paperclip restart.
- **`run-openclaw.mjs`, `run-hermes-cloud.mjs` and `paperclip-run-helper.mjs` (D)** differ from the repo on the server, so D adds only the lines above and never copies them whole.
- **Don't run `vm/worker/install-worker.sh` for C or D.** It copies whole files, including `run-hermes-cloud.mjs` and `run-openclaw.mjs`, whose live copies had fixes the repo lacks. `install-server-set.sh` also copies whole files, so it isn't used.
- **C setting to look at:** `grep -c '^PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE=1' /etc/paperclip/cloud-worker.env`. 681 only adds it to the example file; the kit doesn't change live settings.
- Other long-running services that use ops-common keep the old copy until their next natural restart.

## Not in this kit
- **PC:** the PC's own `owner-approval.mjs`, `hermes-cloud-evidence.mjs` and `run-openclaw.mjs` (647).
- **Hermes:** `hermes/supermemory-guard/apply.py`, `supermemory_guard.py` (647).
- **OpenClaw:** `openclaw/supermemory-guard/apply.mjs`, `supermemory-guard.mjs` (647).
- **`vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs` (622):** a patch tool, not a service. It is now stricter: without its install record it exits with an error. If Paperclip runs it at start-up, that could stop Paperclip starting, so check that first.
- **Run from a checkout, nothing to install:** `install-server-set.sh`, `install-worker.sh`, `cutover.sh` (681), `tools/guard-review`, `tools/pr-gate` (647), documents and tests.

## Tested
On mock servers only; nothing was installed. C and D were tested on the live worker files as read (look only) on 1 Jan 2027, about 3 am Perth, and E on the exact text whose hash the server has.
- C, D and E: 54 checks (check, apply, undo, changed files refused, stop file refused, undo of a B put in by the older kit).
- All five groups in both orders, and the older A and B checks: 82 checks.
- Approval cases run through D's patched live files: 97 tests, including the real OpenClaw job starter.
- A, D and E on the exact live texts of the evening of 31 Dec 2026, after 691 and 692 went live: 37 checks. After A, all eight files equal `review-base` at `463fec5b`.

Not proven: a real cloud job with an approval, and a real restart of the worker with the new key script.
