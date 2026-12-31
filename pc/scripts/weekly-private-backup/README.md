# Weekly private backup (OpenClaw and the Hermes safety fixes)

Josh, 31 Dec 2026 21:27 AWST: "I approve a full weekly backup of OpenClaw and my Hermes safety fixes from my PC, encrypted, with a copy in my private Google Drive."

- **When:** Sundays 6:15 am, called by `estate-drive-copy.sh` ("Estate weekly Drive copy"). `estate-drive-copy.patch` holds the added lines. The first scheduled run is due Sunday 3 January 2027. The copies made on 31 December 2026 were first runs outside the schedule.
- **Where:** installed in `%LOCALAPPDATA%\hermes\pc-control\backups\`. Log: `C:\Users\joshs\Backups\weekly-private.log`. Local copies (newest 4): `C:\Users\joshs\Backups\weekly-private`.
- **Drive:** `Estate Backups/OpenClaw Local` and `Estate Backups/Hermes`. Nothing in Drive is deleted. Archives never go to GitHub.
- **Key:** 1Password, vault "Agent API Keys", item "Hermes PC Nightly Backup Key".
- **Checks each run:** restores the Drive copy to a new folder, compares every file, opens every database, rebuilds the Hermes fixes on the original Hermes, asks Google to confirm the upload, then checks in to the Hub as `backup-openclaw` and `backup-hermes-fixes`.
- **Mail backup:** `run-nightly-mail-backup-local.ps1` calls this script with `--check-in backup-mail ok|fail "<note>"` after each nightly run, so the Hub notices a missed one.
- **Restore:** `python weekly_private_backup.py --restore <archive> --out <empty folder>` (keep the `.sha256` file beside the archive).
- **Left out:** browser web caches, temp folders, installed programs (`node_modules`, `.venv`, `runtime`) under `Tools\OpenClaw`, the tray program itself and its downloaded voice model. Files a running browser keeps locked are listed under `unreadable` in `MANIFEST.json`.
- **Limit:** some saved browser sign-ins and Windows-protected keys only open on this PC and Windows account, so on a new PC those need signing in again.
- **Undo:** put back the previous `estate-drive-copy.sh`.
- **Test:** `python pc/scripts/weekly-private-backup/test_weekly_private_backup.py`
