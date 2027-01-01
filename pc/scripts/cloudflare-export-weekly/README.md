# Weekly Cloudflare settings export (JOSA-1295)

Windows task `Estate_Cloudflare_Export_Weekly` (Sunday 10:00) runs `run-weekly.mjs`, which runs `registry/cloudflare-export.mjs`
with worker source and D1 schema, and writes to `%USERPROFILE%\Backups\cloudflare-export\<yyyymmdd-hhmm>`.

- The read-only Cloudflare key is read at run time from 1Password, using the service account the `agentvault` launcher already uses.
- The output and the log are checked for the key. A failed run stays in a `.partial` folder, prunes nothing and raises an AMBER alert.
- A run also fails if a list other than Pages is empty, a Worker has no saved code, or no D1 table structure was saved.
- Only dated folders directly inside `cloudflare-export` are pruned, after a good run; the newest 8 stay.
- Log: `%USERPROFILE%\Backups\cloudflare-export-logs\weekly.log`.

Install: copy `run-weekly.mjs`, `compare-exports.mjs` and `registry/cloudflare-export.mjs` (always all three) side by side into `%USERPROFILE%\Tools\cloudflare-export-weekly`.
Undo: `Disable-ScheduledTask -TaskName Estate_Cloudflare_Export_Weekly`.
Tests: `node --test pc/scripts/cloudflare-export-weekly/test-run-weekly.mjs pc/scripts/cloudflare-export-weekly/test-compare-exports.mjs`.

## When the PC is busy

Reading the key is tried 4 times, a minute apart, and the export 3 times, 30 seconds apart. Every failed try is in the log. The task runs at normal priority (5), because the Task Scheduler default (7, below normal) is likely to be starved when the CPU is full.

After a good export it compares it with the one before and writes `CHANGES.md` in the new folder: changed addresses, sign-in, firewall and program settings first, new program versions second, and anything the key could not read last. If `CLOUDFLARE_CHANGES_URL` and `CLOUDFLARE_CHANGES_TOKEN` are set, protection changes also become one task for the agents, holding only a count and where to look. Josh is not messaged. A fault in the comparison never fails the backup.

## Server copy

`vm/services/paperclip-cloudflare-export.mjs` runs the same export on the Paperclip server (Sunday 11:20 Perth), so it no longer needs the PC. It runs as its own locked-down user, keeps the newest 8 copies in `/var/lib/paperclip-cloudflare-export` and logs to the journal.

Install: put `paperclip-cloudflare-export.mjs`, `run-weekly.mjs`, `compare-exports.mjs` and `registry/cloudflare-export.mjs` side by side in `/opt/paperclip/cloudflare-export`, add the `.service` and `.timer` from `vm/services`, run the service once and check the result, then enable the timer.
Undo: `systemctl disable --now paperclip-cloudflare-export.timer`. Keep the PC task on until the server copy has run on its own schedule.
