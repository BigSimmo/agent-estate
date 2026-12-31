# Install kit: agent-estate 622, 647 and 681 on the Paperclip server

Nothing here is installed yet. `install.sh` changes the **live** files by patch, so live-only fixes stay. If any file doesn't fit exactly, that whole group stops and nothing is written. It never restarts a service. Source: `review-base` at `823b0a40`.

josh, 31 Dec 2026, 10:03 pm Perth: "I approve merging and installing ... agent-estate PRs 647, 622 and 538" (recorded on each PR; 681 is 538 without its old commits).

| Group | PR | Files, in writing order |
| --- | --- | --- |
| A | 622 | in `/opt/paperclip/services/`: `paperclip-` ops-common, recovery-guards, review-handover, friction-recover, proof-close, blocked-sort, sweeper, guard-proxy (`.mjs`) |
| B | 647 | `/opt/paperclip/worker/adapters/dispatch-cloud.mjs`, `/opt/paperclip/patches/mcp-operator/operator-capabilities.js`, `/opt/paperclip/services/paperclip-guard-proxy.mjs` |
| C | 681 | `/opt/paperclip/worker/`: `hub-checkin.mjs`, `paperclip-cloud-worker.mjs`, `fetch-cloud-secrets.sh`; `/etc/systemd/system/paperclip-cloud-worker.service` |
| D | 647 | in `/opt/paperclip/worker/adapters/`: `owner-approval.mjs`, `hermes-cloud-evidence.mjs`, `run-openclaw.mjs` |

**Independent:** B, C and D don't need A or each other, and any order gives the same files. Usual order: A, B, C, D. Finish one group's checks before the next. If B goes in before A, `undo B` refuses once A is in, so undo A first.

Put 666, 678, 679 and 680 in first: their steps need exact older file versions. D needs 666's `owner-approval.mjs` and refuses the older one. 682 can go before A (tested). After A its whole-file copy would drop A's change, so it would have to go in as a patch.

## Before any group
- Emergency stop clear: `curl -s https://edge.joshsimpson.me/api/estop/state`. Stopped or unreadable: wait. (`apply` also refuses if the server's own stop file is there.)
- No other install, backup or database copy running. Outside 8:30 pm to 3:30 am Perth, unless josh has lifted that hold for this work.
- A and B: no agent answer in progress, because the guard proxy restarts and drops open connections.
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
- A and B: `sudo systemctl restart paperclip-guard-proxy`
- D: none; each cloud job reads these files when it starts
- C: `sudo systemctl daemon-reload && sudo systemctl restart paperclip-cloud-worker` (this reads every worker key from 1Password once, so don't repeat it)

## Undo, one step
```
sudo bash install.sh undo A
```
Then the same restart. Undo refuses if a file changed after the install. A and B share the guard proxy, so undo them newest first.

## Live checks
**A, before:** `check A` confirms the installed Paperclip has `POST /tree-control/preview`. Then prove it answers: with a signed-in board connection, send `{"mode":"cancel"}` to `/api/issues/<a harmless test task>/tree-control/preview`. It must return 200 with an `issues` list. It cancels nothing; it only adds an activity line. If not, don't install A: whole-tree cancels would all be refused.

**B, before:** `check B` prints only the shape of each dispatch key's expiry (for example `string 9999-99-99T99:99:99Z: accepted`), never the date, key or key name. It refuses if a sender that works today would lose its last key. Written dates count from this change on.

**A and B, after the restart:**
1. `node /opt/paperclip/scripts/check-signin-passes.mjs` (or `vm/scripts/` in a checkout). All `PASS`. Exit 1: undo at once. Exit 2: the stop is on, so don't undo; rerun when josh clears it.
2. Within a few hours the Paperclip log shows `POST /mcp/oauth/token 200`.
3. A: the next normal sweep ends without errors. B: one harmless Hermes Cloud task finishes.

**D:** one harmless OpenClaw Cloud task and one harmless Hermes Cloud task finish.

**C, names only.** While a harmless cloud task runs, once before installing and once after:
```
for p in $(pgrep -P "$(systemctl show -p MainPID --value paperclip-cloud-worker)"); do
  sudo cat /proc/$p/environ | cut -z -d= -f1 | tr '\0' '\n' | grep '^PAPERCLIP_'; done | sort -u > /root/names-before.txt   # then names-after.txt
comm -23 /root/names-before.txt /root/names-after.txt
```
Use the same kind of task both times. A missing name the job needs: undo C. In the repo, the lease service already allows the same names, so none should go. Also check `systemctl is-active paperclip-cloud-worker` and one completed cloud task. For a manual copy as well: `cp -p` the four files to `<name>.bak-681` first.

## Read this
- **Guard proxy timing (B).** The live proxy has a live-only rule: 20 seconds for reads, 10 for other lookups. 647 sets 20 for all, on the same line. The kit has a second patch for exactly that live text, and `check B` prints a note when it uses it. After A and B, the proxy equals the merged file (`a5c0647466ae`).
- **`operator-capabilities.js`.** The live copy of 31 Dec, 5:15 pm already has 647's fix, so the kit leaves it alone. If the live file has since become the repo's older version, the kit patches it; it then takes effect only after `ensure-mcp-operator-patch.mjs` and a planned Paperclip restart.
- **`run-openclaw.mjs` (D).** The server's copy differs from the repo, so the kit has a second patch for it. It changes the same two lines and nothing else.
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
101 checks passed on a mock server in the state it should have after 666, 678, 679 and 680: check, apply, undo, all orders above, changed files refused, bad expiry refused, and A, B and C on top of 682. The guard proxy and operator files are the saved live copies of 31 Dec 5:15 pm. `run-openclaw.mjs` is that day's copy plus the 653 kit (`38a471d35e8c`). Not run on the live server, and live hashes were not read.
