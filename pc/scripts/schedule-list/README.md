# PC schedule listing

`pc-schedule-list.mjs` lists the scheduled jobs on this PC into one local file in the census format. It only reads.
Upload to Paperclip is **not built** (`--upload` fails with a plain message).

Run it from an agent-estate checkout: it imports the label filter from `vm/services/`.

```
node pc/scripts/schedule-list/pc-schedule-list.mjs --dry-run
node pc/scripts/schedule-list/pc-schedule-list.mjs --out <listing.md> --state <stamp.txt> ^
  --hermes-jobs <cron\jobs.json> --codex-dir <automations folder> --claude-dir <scheduled tasks folder>
```

The app scheduler locations are not assumed. Find each on the PC and pass it (`--hermes-jobs` once per profile).
One left out or not found is reported as a source problem. The Codex layout (`<id>/automation.toml`) and the Claude
Desktop layout (`<name>/SKILL.md`) are unconfirmed.

Vendor updaters in `IGNORED_TASKS` are not listed; the count is printed. One-shot Hermes jobs are not listed.

## Scheduled task (no installer yet)

- Action: `node.exe` with the arguments above; start in the checkout.
- Trigger: daily. Add "at log on" if wanted: `--state` keeps it to one listing a day.
- Settings: run as the signed-in user, not elevated, hidden; run as soon as possible after a missed start
  (StartWhenAvailable); stop after 1 minute; do not start a second instance; priority 7 (below normal).
- Exit 1 means Task Scheduler was not fully read or nothing was written.
- Undo: disable the task.

## Tests

`node --test pc/scripts/schedule-list/pc-schedule-list.test.mjs` (invented rows; the PowerShell reader needs Windows).
