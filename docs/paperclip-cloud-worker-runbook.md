# Paperclip cloud worker: install, verify, roll back (JOSA-560, phase 1)

Scope: the cloud worker runs the `hermes-cloud` and `openclaw-cloud` seats on the Paperclip VM, so those two agents keep working when Josh's laptop sleeps. Every other agent stays on the PC worker. This change adds code only.

**Cutover status: DONE** (recorded in JOSA-1679, 22 Dec 2026: the 4-hour PC-off test passed and the cutover is closed). The two cloud seats no longer depend on the PC being awake. The code default is unchanged, so the switch in the live env file must stay set; the steps below are kept as the record and for any reinstall. Before changing anything, read the live state with `cutover.sh ... status`. Under the 19 Dec rule an agent may carry out an install or cutover without asking Josh, with a backup, a one-step undo and verification, and after an independent `REVIEW: APPROVE <sha>`. The hard lines still need Josh: any secret outside 1Password, billing beyond caps, and any Hermes Cloud change that is not a signed bundle.

## What changed

| Piece | Where | Notes |
| --- | --- | --- |
| Cloud worker | `vm/worker/paperclip-cloud-worker.mjs` | Same lease protocol as the PC worker: poll, 60 s heartbeat, 409/410 fencing kills the child, run timeout (exit 124), ESTOP check, stop (exit 143), sanitised run env, origin marking. Claims only the two seats; any other lease is handed back. |
| systemd unit | `vm/worker/systemd/paperclip-cloud-worker.service` | Runs as `paperclip-worker`; secrets loaded by `ExecStartPre`. |
| Sidecar | `vm/services/paperclip-lease-sidecar.mjs`, `paperclip-ops-common.mjs` | Worker keys carry `profile`. `cloud` keys claim only `hermes-cloud` and `openclaw-cloud`; all other keys are PC keys. |
| Rollback switch | sidecar env `PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS` | `1` (default, also when unset) = the PC worker still claims the cloud seats. `0` = it does not. |
| Hermes Cloud transport | `vm/worker/adapters/dispatch-cloud.mjs` | Node port of `dispatch-cloud.ps1` + `_dispatch-cloud-api.py`: same guard words and patterns, same still-running/collect logic (PRs 31, 34). SSH over the tailnet to `/opt/data/bin/api-run` over Tailscale SSH, authorised by the VM's tailnet identity (no key). No inbox fallback. |
| OpenClaw Cloud transport | `vm/worker/adapters/watchdog_gw.py` + `pc/adapters/openclaw-dpapi-task.py` | Linux gateway client. Device key and token are root-only files, not DPAPI. |
| Shared adapters | `pc/adapters/run-hermes-cloud.mjs`, `run-openclaw.mjs`, `paperclip-run-helper.mjs` | Windows paths unchanged; Linux branches added. The helper imports `vm/services/paperclip-completion-evidence.mjs` from its own folder, so the installer copies it into the worker adapters folder too. |
| Install and secrets | `vm/worker/install-worker.sh`, `fetch-cloud-secrets.sh`, `cloud-secrets.map.example`, `systemd/cloud-worker.env.example` | |

Default seam: with the sidecar default (`PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS` unset) behaviour is exactly as before this change. The PC worker keeps the cloud seats until the cutover step below.

## Preconditions

1. An independent `REVIEW: APPROVE <sha>` from a non-author agent on this PR.
2. Deploying the worker and the updated sidecar and switching the two seats are agent-doable (backup, one-step undo, verify, ledger). The dedicated Hermes Cloud key and the OpenClaw Cloud device pairing involve new secrets and a Hermes Cloud change, so they follow the secrets rule (1Password only) and the signed-bundle route in Install step 4. A Hermes Cloud guard change still needs Josh's yes in his Claude chat.
3. New secrets live only in the 1Password agent vault and, at runtime, in `/run/paperclip-secrets` (tmpfs, owned by `paperclip-worker`, mode 0400; the directory is `root:paperclip-worker` 0750. The reader refuses any group or other bit). They never go in code, env files, logs or comments.

## Drain (before install, cutover and rollback)

Drain **every seat** before replacing any file, restarting the sidecar, cutting over, or rolling back. An empty lease list does not account for queued runs, pending admissions or uncollected outcomes. Restart loses in-memory records; it does not authorize rerunning work.

1. Verify an upstream hold covering all submission routes and seats, without preventing existing workers from reporting results. Keep that same hold continuously through the change and health verification.
2. With worker authentication, read VM-loopback `GET /worker-leases/drain-readiness`. Require HTTP 200, `ok: true`, `sidecarIdle: true`, `bootReconciliationPending: false`, and numeric zero for `inFlightAdmissions`, `queued`, `running`, `terminalUncollected`, `activeLeases`, and `unknownRuns`. If missing or uncertain, stop. `/worker-leases/status` is not a substitute.
3. Independently reconcile board and worker runs, held claims, terminal receipts and released ownership. A served response is not a durable receipt. Recheck after a minute and immediately before file replacement or restart. Resume intake only after the approved change and health verification.

If a run cannot finish, keep the operation on hold and follow incident reconciliation. Do not restart over it or automatically re-wake it.

**Orphan runs that keep `unknownRuns` above zero (JOSA-1707).** A run the ledger admitted, but whose live record, lease and adoptable record are all gone (usually a queued run lost to a restart), can never report an outcome, so it blocks drain for good. Never edit the ledger by hand. With worker authentication, send VM-loopback `POST /admin/settle-orphan-run` with `{"runId":"<id>"}`, one run at a time. That only checks. It refuses unless nothing still owns the run and Paperclip's own record shows it `failed`, `cancelled` or `timed_out` at least 10 minutes ago. Keep the returned `receipt`, then repeat with `"apply":true`. The row is settled as `failed`/`lease_lost` and kept, so the run id can never run again. A `succeeded` run is always refused and needs a person to look. There is no undo through the API: back up the state file and `.runs.sqlite` first (see the ledger note in `paperclip-lease-sidecar.mjs`). After the last one, read drain readiness again.

**Adopt on boot (20 Dec 2026).** A sidecar with adopt-on-boot persists a slim record for every leased remote run (lease id, run-token hash, deadline; never the token or the run's env) in the run ledger's `adoptable_runs` table. On restart it re-adopts each run whose lease is unexpired, inside its deadline and not terminal in the ledger, so a running PC job keeps heartbeating and completes; `adoptedRuns` in drain-readiness and `/worker-leases/status` shows how many it took back. Queued runs are not persisted and are still fenced by a restart. The record is saved on the worker's first heartbeat for the lease, not when the sidecar grants it, so the hand-off is confirmed: if the sidecar dies between grant and first heartbeat, there is no record, nothing is adopted, and the run is fenced exactly as before adoption existed. Until that first heartbeat the run counts in `unadoptableRuns`, so a relaxed restart waits about one heartbeat interval after a new claim. So:

- **First install of this version:** keep the full drain hold above. The sidecar being replaced wrote no adoptable records, so any run it leased is still lost on restart.
- **After that:** a restart (including a sidecar-only upgrade) no longer needs the long drain hold for running jobs. It still needs, in drain-readiness immediately before the restart: HTTP 200, `ok: true`, `bootReconciliationPending: false`, and numeric zero (`=== 0`; a missing field counts as a fail) for `queued`, `inFlightAdmissions`, `unknownRuns`, `terminalUncollected` and `unadoptableRuns`. Queued and in-flight registrations are not adopted; a leased run whose adoptable record failed to save would still be fenced; and a finished run whose outcome the worker has not collected keeps its summary only in memory, so a restart would lose it. Keep the independent board reconcile (Drain step 3). `unadoptableRuns` covers only a failed save: adoption is also refused for an expired lease (18-minute TTL), a passed deadline, ESTOP at boot, or no spare capacity, and those runs are fenced as before. Rollback to an older sidecar stays safe for the ledger (the table is ignored), but that older binary fences every leased run again, so drain fully before rolling back. The older binary does not report `unadoptableRuns` and never deletes adoptable rows, so a roll-forward within a lease's TTL can re-adopt a run the old binary already refused; the ledger still fences re-registration, but the issue lease stays held until the TTL ends.

## First-time upgrade from a sidecar without drain-readiness

The VM sidecar deployed before 19 Dec has no `/worker-leases/drain-readiness` (HTTP 404 with valid worker auth), so step 2 of Drain cannot run before the first upgrade. Use this bootstrap once; every later change uses Drain as written.

0. **Env.** Confirm which env file the running `paperclip-lease-sidecar` unit loads (`systemctl cat paperclip-lease-sidecar`). The old sidecar never needed `PAPERCLIP_SIDECAR_STATE_FILE`; the new one refuses to start without it. If missing, copy the env file to a root-only backup first (so undo restores it byte for byte), then add `PAPERCLIP_SIDECAR_STATE_FILE=/var/lib/paperclip-lease-sidecar/state.json` (no secret) and create `/var/lib/paperclip-lease-sidecar` owned by the sidecar's service user (`paperclip-auto` on the VM), mode 0700. Do not create the state file itself; the new sidecar writes it. Editing the file must not restart any service; a shared file such as `/etc/paperclip/paperclip.env` is read again only when a unit restarts.
1. **Hold (mandatory): Paperclip task drain.** Use the instance task drain, which stops new runs starting and keeps wakeups queued without cancelling running runs: `POST /api/instance/task-drain` with `ttlMs` set to the approved window. The guard proxy on port 3101 refuses this call for the sidecar automation key (403 `forbidden_automation_scope`, seen 20 Dec), so send it by the route Josh approved for the upgrade, and stop if none is approved (at most 90 minutes for J2), `GET` to watch it, `DELETE` to lift it (instance admin; `server/routes/instance-settings.js`). Do not pause agents: an agent status of `paused`, by the Pause action or by an edit, makes a background worker cancel that agent's running and queued runs. ESTOP is not a hold either: only Josh lifts it. The drain lives in Paperclip's memory, so any restart of `paperclip.service` ends it early (and also restarts the sidecar, which is bound to it): tell every other session to stay off the VM for the window. If Paperclip restarts before step 3, lift nothing, re-POST the drain and start again from step 1. If it restarts during steps 3-5, re-POST the drain at once, check the sidecar is in the state the current step expects, re-check drain active runs 0 and sidecar active leases 0, and carry on from the current step; if any run started in the gap, stop and follow incident reconciliation. Re-POSTing never extends the hold past 90 minutes from the first POST. The drain does not stop the old sidecar handing out PC work: a PC poll can check out `todo`/`in_review` issues and queued wakeup requests directly, with a lease held only in the sidecar's memory and no heartbeat run. So wait until the drain reports no active runs AND the sidecar reports no active leases, then freeze PC polling as in step 3. The undo for this step is `DELETE /api/instance/task-drain` (or let `ttlMs` expire).
2. **Preflight (read-only).** As root on the VM, from the reviewed checkout:

   ```bash
   node vm/worker/sidecar-upgrade-preflight.mjs --env-file "$sidecar_env" --out /root/sidecar-preflight.json
   ```

   It passes only when: the env file has what the new sidecar needs to start (state file path, strong automation key, strong worker token or loadable per-agent keys); the new sidecar module imports and its `LeaseStore` loads a private copy of the saved state and any run ledger, with no leases or claim holds; the old sidecar's authenticated `/worker-leases/status` shows no active leases; the board's live runs (`/api/companies/:id/live-runs`) include no running run, with queued runs reported as held work (a full page must end in held work, since running runs come first; live-runs does not list scheduled retries, and a retry that starts shows up as running or in the drain's `activeRuns`); and the task drain is on with `activeRuns: 0`. It takes two observations `--recheck-sec` (default 60) apart. URLs must be loopback. Note that `/worker-leases/status` on the old sidecar runs its boot reconciliation, which can rebuild in-memory leases from the board; the check then reports them. Record its `[PROOF]` line.
3. **Backup.** First: `GET` the drain and confirm at least 30 minutes of its window remain (otherwise lift it and try another time); re-read drain active runs 0 and sidecar active leases 0 immediately before the stop. Freeze PC claims: with the sidecar showing no active leases (so the PC worker has no child running), stop the PC worker and record how to start it again; this step's undo is starting it. On the PC as of 20 Dec 2026 that means: `Disable-ScheduledTask Paperclip_PC_Worker` (the PC link watchdog restarts the worker every minute unless its task is disabled; it leaves a disabled task alone), then `Stop-ScheduledTask Paperclip_PC_Worker`, then stop EVERY remaining worker process, not just the task's: list them (`Get-CimInstance Win32_Process` filtered on a command line naming the PC worker script) and stop each with `Stop-Process -Id <pid>` because a leftover copy with no task behind it has been seen (20 Dec, pid 59352, started by hand). Undo: `Enable-ScheduledTask Paperclip_PC_Worker` then `Start-ScheduledTask Paperclip_PC_Worker`; do not restart leftover copies. Then re-read the list (no worker process for 2 minutes, which also proves the watchdog did not bring one back) and the sidecar's active leases: still zero, or start the PC worker again, wait and repeat. Check that stopping the sidecar cannot stop Paperclip: `systemctl show -p RequiredBy,BoundBy,ConsistsOf paperclip-lease-sidecar` must not name `paperclip.service` (the sidecar being `PartOf`/`BindsTo` Paperclip is the safe direction); if it does, stop. Note `paperclip.service`'s `MainPID` and `ActiveEnterTimestamp`. Stop `paperclip-lease-sidecar` only, then confirm `paperclip.service` is still active with the same `MainPID` and timestamp and `GET /api/instance/task-drain` still shows the drain active. Then `tar` `/opt/paperclip/services`, `/etc/paperclip`, the sidecar unit and the saved state file with any `.runs.sqlite*` files into a root-only directory; record the path and sha256. Stopping first keeps the state file and ledger consistent (see the ledger note in `paperclip-lease-sidecar.mjs`).
4. **Upgrade and install.** Install steps 1-3 and 5 below. Step 1 (`install-worker.sh`) is the step that replaces `/opt/paperclip/services/paperclip-lease-sidecar.mjs` and `paperclip-ops-common.mjs`. Re-run the preflight with `--services-dir /opt/paperclip/services` (it tests the installed copy; the old sidecar is stopped, so expect the legacy status check to fail and confirm only that env and state pass), then start `paperclip-lease-sidecar`.
5. **Verify.** Authenticated `GET /worker-leases/drain-readiness` now answers 200 with `ok: true` and every count zero, start the PC worker again with step 3's undo (`Enable-ScheduledTask Paperclip_PC_Worker`, then `Start-ScheduledTask Paperclip_PC_Worker`) and confirm it polls (`lastPoll.pc` recent in `/worker-leases/status`; the new sidecar reports `lastPoll`, the old 14 Dec build does not, so before the install only the process list and zero leases can show the freeze held), then lift the hold (`DELETE /api/instance/task-drain`) and confirm runs start.
6. **Undo.** Roll back to the old sidecar only if ALL of these hold: no `.runs.sqlite*` file exists beside the state file; the saved state has no `remoteRunLedger`; `activeLeases` and `legacyClaimHolds` in it are both empty; and authenticated drain-readiness (if the new sidecar answers) shows every count zero. Then stop the new sidecar, restore the backup, start the old sidecar, start the PC worker again with step 3's undo (Enable, then Start the task) and lift the hold (`DELETE /api/instance/task-drain`). If any condition fails, do not roll back: the old binary ignores the run ledger and leases only the new state records. Keep the hold and fix forward under incident reconciliation.

## Install (after approval)

0. Pass all drain checks above before step 1. Keep intake held through step 6 and health verification.
1. `sudo bash vm/worker/install-worker.sh --dry-run`, read it, then run it without the flag (the file is also executable: `sudo vm/worker/install-worker.sh`). It also installs `openclaw-rewake.mjs`, which `run-openclaw.mjs` imports, and `paperclip-completion-evidence.mjs`, which `paperclip-run-helper.mjs` imports from its own folder. It creates the `paperclip-worker` user, copies the worker, adapters and unit, and installs the example env file. It does not start anything.
2. Copy the origin-rules module from ai-rules into `/opt/paperclip/worker/` beside the worker (the worker loads it from there).
3. Edit `/etc/paperclip/cloud-worker.env` (no secrets): set `HERMES_CLOUD_SSH_HOST` to Hermes Cloud's full MagicDNS name (`*.ts.net`; the short name `hermes-cloud` does not resolve on the VM), `HERMES_CLOUD_SSH_USER=hermes`, and `OPENCLAW_UPSTREAM_HOST`. Leave `HERMES_CLOUD_SSH_KEY_FILE` unset.
4. Install the 1Password CLI (`op`) on the VM first; `fetch-cloud-secrets.sh` needs it. Then create `/etc/paperclip/cloud-secrets.map` from `cloud-secrets.map.example` (root, 0600) with the real vault references, and the root-only 1Password service-account token file `/etc/paperclip/op-service-account.token`. Pin the Hermes Cloud host key in `/etc/paperclip/hermes-cloud.known_hosts`.
   **Hermes Cloud SSH access: tailnet access rule, no key (20 Dec 2026).** Hermes Cloud runs Tailscale SSH (server banner "Tailscale", auth method "none"), which authorises by the caller's tailnet identity and ignores authorised keys; the signed-bundle tool also refuses authorised-key files. So there is no dedicated SSH key and no bundle. Instead add a tailnet SSH rule that lets only the Paperclip VM reach Hermes Cloud as user `hermes`, with action `accept` (not `check`: a check rule needs a browser re-auth, which BatchMode fails). Save the previous tailnet policy first (undo = restore it) and check that existing routes you depend on (the PC's) still work. Josh approved this route in his Claude chat on 20 Dec 18:41 AWST. Any other Hermes Cloud config change still goes ONLY as a signed bundle with Josh's exact Apply line; no live edits on Hermes Cloud, no always-allow, no Telegram or Desktop approval.
5. Add a worker key to the sidecar key store with `"profile": "cloud"` and agent `"*"` (hash only; the key value goes to the vault). Cloud-profile keys can claim only the two cloud seats.
6. Recheck all drain conditions before restarting `paperclip-lease-sidecar`. Resume intake only after health verification. `PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS` is still unset.
7. Pair the VM's OpenClaw device (a person at the console, `OPENCLAW_ALLOW_KEY_CREATE=1`); store the key in the vault. Run the pair command with the token and key in a temporary root-only folder (the worker user cannot create the key in `/run/paperclip-secrets`), save the key to the vault, then remove the folder.

## When the worker keeps failing to start

Every start reads all the worker's keys from 1Password, whose daily limit is shared by every agent. `vm/worker/start-gate.sh` runs first (`ExecCondition`) and limits the retries: quick failures in a row wait 15 s, 30 s, 1, 2, 4, 8 and then 15 minutes, and the ninth start is not made. The unit then stays `inactive` and one Telegram message goes out through `/etc/paperclip/notify.env`. A run of 10 minutes or more clears the count, so a single crash restarts in 15 seconds as before.

- **While it is stopped, nothing takes Hermes Cloud or OpenClaw Cloud jobs.** Read `journalctl -u paperclip-cloud-worker -n 50`, fix the cause, then `systemctl start paperclip-cloud-worker`. That start has a clean count.
- To skip a wait in progress: `systemctl stop paperclip-cloud-worker; rm -f /run/paperclip-cloud-worker.starts; systemctl start paperclip-cloud-worker`.
- `systemctl start` returns only when the wait is over; add `--no-block` if a count is already running.

**Add it to a running worker** (one restart; do not use `install-worker.sh`, which also replaces the sidecar):

1. Check that 1Password answers and that no cloud job is running. Back up `/opt/paperclip/worker/fetch-cloud-secrets.sh` and `/etc/systemd/system/paperclip-cloud-worker.service`.
2. Install `start-gate.sh` and `fetch-cloud-secrets.sh` (root, 0755) into `/opt/paperclip/worker/`, then the unit file (root, 0644), then `systemctl daemon-reload`. The gate must be there before the unit that calls it.
3. `systemd-analyze verify paperclip-cloud-worker.service`, then `systemctl restart paperclip-cloud-worker`.
4. Check: `active`, the log says how many secret files were written, `/run/paperclip-cloud-worker.starts` starts with `0`, and the sidecar shows a fresh cloud poll.

Undo: put both backups back, `systemctl daemon-reload`, `systemctl restart paperclip-cloud-worker`, then remove `start-gate.sh`.

## Verify (before cutover)

- `systemctl enable --now paperclip-cloud-worker` (enable, so it starts again after a VM reboot; `install-worker.sh` only installs the unit), confirm `systemctl is-enabled paperclip-cloud-worker` says `enabled`, then `journalctl -u paperclip-cloud-worker -n 50`: polling, no secret text.
- `curl -s http://127.0.0.1:3102/worker-leases/status` (with the worker auth the sidecar requires): the `lastPoll` entry keyed `cloud:cloud` (or bare `cloud`) is recent; `pc:cloud` is the PC worker and does not count. Its `at` is in milliseconds.
- `sudo -u paperclip-worker node /opt/paperclip/worker/adapters/dispatch-cloud.mjs -Health -Json` (as the service user, with the unit's env and secrets loaded, so it reaches Hermes Cloud as the VM's own tailnet identity), run once with the PC awake and once with the PC asleep: `https_health` and `ssh_health` must both be `ok` and `ok` true. HTTPS alone does not pass; an SSH failure (tailnet rule missing, host key mismatch) fails the check.
- With the PC worker still claiming (switch unset), the cloud worker only receives work if the PC worker is asleep. Run one harmless test issue per seat and confirm the run completes with exit 0 and the origin marking is present.
- The Edge Hub shows `paperclip-cloud-worker` fresh (under 10 minutes). Needs `EDGE_HUB_CHECKIN_URL` in the unit env and `edge-hub-checkin.key` in the secrets map; optional `CLOUD_WORKER_CHECKIN_SEC` (default 300).
- ESTOP: create the cloud ESTOP marker, confirm the next run is refused (fail closed), remove it.

Gate check: `vm/verification/cloud-cutover-gate.mjs` automates the per-seat test above. It creates one probe issue per cloud seat, waits for each to be done with a GATE-OK comment and proof it ran on the cloud (the origin marking if the run record carries it; Paperclip 2026.1207.0 never stores it, so with `--sidecar-status-url` a lease on the probe seen with worker profile `cloud`, and none on another profile, also counts; a probe that finishes between sidecar polls can instead be proved by `--worker-telemetry-file /var/log/paperclip-worker/bridge-telemetry.jsonl`, the VM cloud worker's own run log, matched on issue, seat, an `ok`/`result_received` outcome and a time after the probe was created), and with the optional flags also checks the sidecar's cloud `lastPoll` and whether the PC was asleep throughout. Exit 0 means every check passed; it never prints any token. The sidecar URL must be loopback. The hub check-in URL uses its own token (`PAPERCLIP_PC_CHECKIN_TOKEN`), never the board key or worker token. Every request times out after `--http-timeout-sec` (default 15).

```
PAPERCLIP_API_URL=<board url> PAPERCLIP_API_KEY=<key> PAPERCLIP_WORKER_TOKEN=<token> PAPERCLIP_PC_CHECKIN_TOKEN=<hub token> \
  node vm/verification/cloud-cutover-gate.mjs --company-id <uuid> \
  --sidecar-status-url http://127.0.0.1:3102/worker-leases/status --pc-checkin-url <edge hub check-in url> --out gate.json
```

## Cut over

Status: **done** (see the top of this page). Exact steps, kept for a reinstall, once Install and Verify are complete:

Use the sidecar env file confirmed for the running unit (`/etc/paperclip/paperclip.env` on the current VM). Set `sidecar_env` to its absolute path on the VM and run these commands from a checkout pinned to the reviewed commit: `git -C <checkout> rev-parse HEAD` must equal the merge commit recorded on the cutover task before you start.

Order, with no step skipped: hold intake (task drain, see "First-time upgrade") → drain checks → drill backup → flip → verify → lift the hold → 4-hour gate (5a). Lift the hold only after `flip` has printed the undo command, which it does only after the sidecar confirms the cloud route.

1. Take and verify the drill backup. Record the printed backup path and keep the backup private because it contains the full env file.

   ```bash
   sudo bash vm/worker/cutover.sh --env-file "$sidecar_env" drill
   sudo bash vm/worker/cutover.sh --env-file "$sidecar_env" status
   ```

   `drill` refuses unless `paperclip.service` does not depend on the sidecar (so a sidecar restart cannot restart Paperclip) and the sidecar unit passes `systemd-analyze verify`. Besides the env copy it writes `<env>.drillstate.<time>.tar` (0600) with the sidecar unit, its state file and run ledger. Only the newest two drills and tarballs are kept.

2. Run one harmless test issue per seat (`hermes-cloud`, `openclaw-cloud`) with the PC worker still claiming. Each must complete with exit 0 and carry the origin marking. Record the issue IDs.
3. Drain all seats using the checks above and keep intake held.
4. After the final drain check, flip with a successful drill less than 24 hours old. If the env file changed since the drill, repeat the drill before flipping. `flip` reads the sidecar's authenticated drain-readiness itself and refuses unless every runbook drain condition holds (it uses `PAPERCLIP_WORKER_TOKEN` from the env file, or `CUTOVER_WORKER_TOKEN` when the shared token is disabled). It also requires the cloud worker to be enabled and running and repeats the dependency check. It pins the drill it used as `<env>.preflip` (atomically, never overwriting), updates the flag and restarts the sidecar. It then polls `/worker-leases/status` for up to `CUTOVER_VERIFY_SEC` seconds (default 90) until the sidecar reports `pcClaimsCloudAgents: false` and a cloud-worker poll (`cloud:cloud`) under 2 minutes old; if that never happens it runs `undo` by itself and exits non-zero. Only on success does it print the undo command. Both sidecar URLs (`CUTOVER_DRAIN_URL`, `CUTOVER_STATUS_URL`) must be loopback. After the flip, `drill` and a second `flip` refuse until `undo` has run, so a later drill can never become the undo target.

   ```bash
   sudo bash vm/worker/cutover.sh --env-file "$sidecar_env" flip --drain-ok
   sudo bash vm/worker/cutover.sh --env-file "$sidecar_env" status
   ```

5. Confirm the flag is `0` and verify sidecar health before reopening intake. With the PC worker stopped or the PC asleep, check that `/worker-leases/status` shows a recent cloud worker's own `lastPoll` entry (`cloud:cloud` or `cloud`; a `pc:cloud` entry is the PC worker and does not count) and that one more test issue per seat completes through the cloud worker alone.
5a. **4-hour PC-asleep gate, run on the VM, with automatic undo.** Nothing in the gate or its undo may depend on the PC. Put the keys in a root-only file (`/root/b6-gate.env`, 0600) with `PAPERCLIP_API_URL`, `PAPERCLIP_API_KEY`, `PAPERCLIP_WORKER_TOKEN` and, if the hub check is used, `PAPERCLIP_PC_CHECKIN_TOKEN`. Then start the gate as a transient VM unit that undoes the cutover by itself if the gate fails, and still ends failed so the failure is visible:

   ```bash
   sudo systemd-run --unit=b6-cutover-gate --property=EnvironmentFile=/root/b6-gate.env --property=TimeoutStopSec=300 \
     --property='ExecStopPost=/usr/bin/bash <checkout>/vm/verification/b6-gate-stop.sh <checkout>/vm/worker/cutover.sh /etc/paperclip/paperclip.env <cutover task issue id>' \
     /usr/bin/node <checkout>/vm/verification/cloud-cutover-gate.mjs --company-id <uuid> \
       --min-duration-min 240 --probe-interval-min 60 --timeout-min 45 \
       --sidecar-status-url http://127.0.0.1:3102/worker-leases/status --pc-checkin-url <edge hub check-in url> \
       --out /root/b6-gate.json
   ```

   The undo lives in `ExecStopPost` (`vm/verification/b6-gate-stop.sh`), so it runs however the gate ends except a pass (exit 0) or an input error (exit 2; fix the command and start again). Whatever the ending, the stop script writes the outcome (`SERVICE_RESULT:EXIT_STATUS`, whether the undo ran and succeeded, and the gate report's pass, rounds and abort reason) to the journal and posts it as a comment on the cutover task, using the board key from the gate env. `TimeoutStopSec=300` gives the undo time to stop the cloud worker (up to 30 s), restart the sidecar and wait out `CUTOVER_VERIFY_SEC` (90 s) without systemd killing it. Check `command -v node` matches `/usr/bin/node` on the VM first; a wrong path fails to start (exit 203) and also runs the undo, which is harmless before the flip. A real gate failure (exit 1), a kill, an out-of-memory kill, `systemctl stop b6-cutover-gate` or a VM shutdown during the gate all undo the cutover. `cutover.sh` takes the worker token from `PAPERCLIP_WORKER_TOKEN` in the gate env when the sidecar env has none. This automatic undo runs with intake open and no drain; that is the one exception to rollback gate 3 below, and it changes only the flag line.

   The gate cannot pass before 240 minutes. It re-runs the per-seat probes every hour and on every poll checks `pcClaimsCloudAgents: false` and that the cloud worker is alive: a fresh cloud poll, or a fresh heartbeat on a cloud seat's lease while every slot is busy (`--sidecar-max-age-sec`, default 120); any miss fails it at once. `--timeout-min` is per probe round. Watch with `systemctl status b6-cutover-gate` and `journalctl -u b6-cutover-gate`. Exit 0 = gate passed. On failure the unit has already run `undo` (which stops the cloud worker and waits until the sidecar reports PC claim mode); the stop script has already posted the result on the cutover task; check it arrived (post the journal tail and `/root/b6-gate.json` by hand only if it did not), then verify the PC route. Remove `/root/b6-gate.env` when done.
6. Record the cutover date, test issue IDs and backup path in the ledger, then update the status line above.

`undo` puts back the flag value from the pinned `<env>.preflip` (or the newest drill if no pin exists; a pin that is a symlink or not a regular file makes it stop instead), rewriting only the flag line so other env edits made since the flip survive. It does nothing if the env is not cut over and no pin remains; if the flag is already restored but the pin remains (a retry after a failed restart or check), it redoes only the stop, restart and check, and refuses a backup whose flag is itself `0`. It stops the cloud worker, rewrites the flag, restarts the sidecar and waits for `pcClaimsCloudAgents: true`. Only then does it rename the pin to `<env>.preflip.restored.<time>`; it prints `status` and exits non-zero if any step could not be confirmed. Verify health and the previous worker route before reopening intake. When the rollback gates below are met, run:

```bash
sudo bash vm/worker/cutover.sh --env-file "$sidecar_env" undo
```

## Roll back (one setting; undo for the cutover)

**Flag-only rollback is supported.** `cutover.sh --env-file <env> undo` changes only the cutover flag line, logs the drain counts it saw first, stops the cloud worker, restarts the sidecar and waits for PC claim mode. That is the supported way to put the PC route back after a cutover: hold intake first when you can (task drain), and get Josh's go for a manual undo (the 5a gate's automatic undo needs his pre-authorisation, given with the J5 approval). The gates below are for the different, harder case of rolling back lease state or the sidecar version, which this checkout cannot do safely without the independent adapters named there.

For local readiness, the trusted operator adapter can use `readDrain: () => readLocalDrain(workerToken)` from `paperclip-worker-rollback.mjs` with the existing in-memory worker credential and verified loopback port (default 3102). Never supply trust settings or credentials from the recovery files. This adapter reads only the local observer; it cannot close intake or attest upstream receipts. The current evidence reader is restricted to small Linux fixtures and is not an installed rollback executable.

1. Pass all drain checks above. Before any change, use `preflightWorkerRollback` in `vm/services/paperclip-worker-rollback.mjs` through an independently administered caller. It must supply authenticated, read-only drain readiness, the live all-seat hold observation, pinned trust and one-use challenge storage outside the recovery set, and a current reconciliation report bound to the measured candidate. The check re-reads readiness and hold after consuming the challenge. It returns review eligibility only, not authority to restart or restore. If these adapters or independent evidence are unavailable, **stop**; there is no supported lease-state or sidecar-version rollback in this checkout without them (the flag-only undo above is unaffected).
2. A matched lease JSON/SQLite pair can be stale. Require every later fence and completion to be accounted for with durable receipts and released ownership. Keep lease JSON, its paired SQLite ledger, and any recovery files together; do not restore only JSON or downgrade to a runtime that ignores the ledger. The operator must pin the measured artifact and enforce the same hold through the separate approved action.
3. Only after the above gates and separate operational approval, run `cutover.sh ... undo` while intake remains held. It stops the cloud worker, puts back the pre-flip setting (`PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS=1` or unset) and restarts the sidecar. The 5a gate's automatic undo is the same command run without a hold; confirm Josh's J5 approval covers that before starting the gate. Verify the intended worker route and health before reopening intake. Do not replay an interrupted run.

## Tests

```
node --test vm/worker/tests/*.test.mjs vm/services/*.test.mjs pc/adapters/tests/*.test.mjs
python -I -m unittest discover -s vm/worker/tests -p "test_*.py"
node --test vm/verification/cloud-cutover-gate.test.mjs
python -I -m unittest discover -s vm/verification -p "test_*.py"
```

Windows-only tests skip on Linux. The Python tests skip on Windows where they need Linux paths.
