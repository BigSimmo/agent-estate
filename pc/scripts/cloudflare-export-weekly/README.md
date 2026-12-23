# Weekly Cloudflare settings export (JOSA-1295)

Windows task `Estate_Cloudflare_Export_Weekly` (Sunday 10:00) runs `run-weekly.mjs`, which runs `registry/cloudflare-export.mjs`
with worker source and D1 schema, and writes to `%USERPROFILE%\Backups\cloudflare-export\<yyyymmdd-hhmm>`.

- The read-only Cloudflare key is read at run time from 1Password, using the service account the `agentvault` launcher already uses.
- The output and the log are checked for the key. A failed run stays in a `.partial` folder, prunes nothing and raises an AMBER alert.
- A run also fails if a list other than Pages is empty, a Worker has no saved code, or no D1 table structure was saved.
- Only dated folders directly inside `cloudflare-export` are pruned, after a good run; the newest 8 stay.
- Log: `%USERPROFILE%\Backups\cloudflare-export-logs\weekly.log`.

Install: copy `run-weekly.mjs` and `registry/cloudflare-export.mjs` side by side into `%USERPROFILE%\Tools\cloudflare-export-weekly`.
Undo: `Disable-ScheduledTask -TaskName Estate_Cloudflare_Export_Weekly`.
Tests: `node --test pc/scripts/cloudflare-export-weekly/test-run-weekly.mjs`.

## When the PC is busy

Reading the key is tried 4 times, a minute apart, and the export 3 times, 30 seconds apart. Every failed try is in the log. The task runs at normal priority (5), because the Task Scheduler default (7, below normal) is likely to be starved when the CPU is full.
