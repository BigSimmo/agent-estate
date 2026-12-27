# PC care

| File | What it does | Changes anything? |
|---|---|---|
| `pc-care-report.mjs` | Monthly report: disk space, virus protection, updates, restarts, disk encryption, Node lock, failed scheduled jobs, and what the rebuild kit can't find | Writes one report file. `--notify` runs the given notify script only when something needs a look |
| `install-pc-care-task.ps1` | Preview, `-Install`, `-Undo` for the monthly task | Only with `-Install` / `-Undo` |
| `devdrive-restart-check.ps1` | Proves the D: virtual disk comes back after a real restart (`-Stage Before`, restart, `-Stage After`) | One small state file |
| `drive-copy-restore.mjs` | Test restore of the newest weekly code copy in Drive | Temp folder only, removed after |

Tests (made-up data): `node --test pc/scripts/pc-care/test-*.mjs`. The restart-check tests need PowerShell and skip without it.
Scheduled jobs that run as SYSTEM are hidden from a normal window, so the kit list can show them as missing.

Use `node drive-copy-restore.mjs <root> --expected <inventory.json>` with an independent JSON array of expected bundle filenames from the backup plan, e.g. `["one.bundle","two.bundle"]`. Do not derive it from the folder being checked. A weekly set must be dated within the past eight UTC calendar days, contain all expected files and pass verification for every bundle. Files outside the Git bundle set are counted separately and remain untested.
