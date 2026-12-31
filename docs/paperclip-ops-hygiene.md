# Paperclip hygiene, cost ledger, restore drill and no-PC diagnostics

These jobs run on the Paperclip VM. Merging the pull request does not install them.

## Hygiene (`paperclip-hygiene.mjs`, called by the sweeper)

- Unowned `todo` and `in_review` tasks get an owner by keyword routing. Live by default (`PAPERCLIP_HYGIENE_ASSIGN=off` turns it off).
- Mondays after 09:00 AWST the sweeper writes `sweeper-blocked-week` on the daily-brief issue: identifiers of tasks blocked more than 7 days. The list does not change any task.
- Closing superseded tasks is dry-run by default (`PAPERCLIP_HYGIENE_CLOSE=report`). Set `on` only after a preview looks right.
- JOSA-1894 and JOSA-2092 are never touched. Person-owned, `needs=josh`, tracking-only and clinical-lane tasks are left alone.
- Goal over time: cancellations under 15%. This pass does not cancel blocked work just because it is old.

Undo: restore the previous `paperclip-sweeper.mjs` and remove `paperclip-hygiene.mjs`. Assigned owners stay until someone changes them.

## Cost ledger (`paperclip-cost-ledger.mjs`)

Each finished run appends one JSON line to `/var/lib/paperclip-cost/ledger.jsonl`: model tier, tokens, duration, outcome. No titles or prompts. The PC switchboard hook `switchboardModelForTask` reads a summary and, for triage, prefers the light model when that tier finishes as well.

## Monthly restore drill (`vm/scripts/paperclip-r2-restore-drill.mjs`)

Set for day 1 at 10:00 AWST, but not recorded as switched on: the register still marks `vm-paperclip-r2-restore-drill` as `paused`. Dry-run lists the newest `r2:paperclip-backups/daily/*.tar.gz.age`. `--apply` copies it to a temp folder, decrypts with the age identity from `PAPERCLIP_BACKUP_AGE_IDENTITY_FILE` (never printed), restores only onto the isolated cluster at `127.0.0.1:55432` as user `drill`, counts rows, then deletes the temp folder. It refuses to apply unless `PAPERCLIP_DRILL_PGHOST`, `PAPERCLIP_DRILL_PGPORT` and `PAPERCLIP_DRILL_PGUSER` name that cluster, and it never falls back to live `PGHOST`/`PGPORT`/`PGUSER`. `--post` sends pass/fail counts to Edge Hub `/api/backup-gate`.

## No-PC diagnostics and inbox drain

`paperclip-vm-diagnostics` listens on the Tailscale address, port 8743. `GET /health` is open. `GET /diagnostics` needs `Authorization: Bearer` matching an existing secret this service already receives from `/etc/paperclip/paperclip.env`: `PAPERCLIP_SWEEPER_WRITER_KEY`, or `PAPERCLIP_AUTOMATION_KEY` if the writer key is unset. It does not read the cloud-worker key and does not create a new diagnostics key file. Read-only: boot time, OOM and journal excerpts, service status, CPU, memory, disk, DB folder size, recent run durations.

`paperclip-inbox-drain.timer` (also still `paused` in the register) asks the hub whether the inbox drain pulse is older than 30 minutes and, if so, `POST /api/inbox/flush` with the existing hub token. Dry-run without `--apply`.

Install during the usual VM window, with a backup of replaced files, and do not restart a service while a job is running.
