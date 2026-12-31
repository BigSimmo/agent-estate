# W5 monthly restore drill (JOSA-952)

_Last updated: 2026-12-19 by an agent. Last checked: 2027-01-01 by Claude (partly: the PC install)._

This is an offline rehearsal of the restore and evidence path, **not a test of estate backups**. The runner generates a deterministic unencrypted synthetic ZIP, checks its SHA-256 against a pinned reference, extracts the complete fixture to a new scratch directory, checks every restored file on disk against its pinned SHA-256, then removes the scratch directory. The runner accepts no input or output arguments. It does not read backup folders, invoke historical W5 tooling, access a key, open a database, start a service, or send a report off-host. The Claude artifact’s design sections could not be verified; this standalone staging does not imply approval for activation, real-data testing, or credential access.

## Run and interpret

From a dedicated, writable, non-live working directory, use an absolute path to the reviewed script and a trusted Python 3.11+ interpreter:

```text
python -I -B <absolute-path-to-w5_restore_drill.py>
```

The runner emits one JSON receipt to stdout and exits `0` on pass, `1` on a drill failure. A missing receipt (e.g. scheduler, interpreter, or timeout failure) is not a pass. `archive_hash_match` describes the synthetic ZIP; `restored_hash_match` describes the restored files. `null` means not established, not a mismatch. The receipt includes `matched_members` and `expected_members`, plus the actual level:

| Level | Meaning in this runner |
| --- | --- |
| L0 | No verified archive checksum. |
| L1 | Archive checksum matched; full extraction and verification did not complete. |
| L2 | Not applicable: the synthetic archive is unencrypted. No decryption claim. |
| L3 | Complete synthetic extraction, all restored hashes match, scratch removed. |
| L4/L5 | Not attempted. A scratch directory is not service isolation. |

Never present a synthetic pass as proof that an estate backup decrypts or recovers. A future real-data drill must separately establish scope, read-only backup selection and expected hash provenance, approved key access for encrypted formats, and no connection to the live estate. Before claiming L4/L5, verify service isolation (including network denial, no live mounts/credentials or service pairings, and separate runtime state), then prove start or health and counts against that backup’s baseline. Josh alone supplies any reserved consent.

## Windows monthly install/undo design — not installed

1. Select a dedicated non-admin local task identity and local NTFS directories: read-only reviewed code and writable scratch/receipt folders restricted to the task identity and operators. Do not mount backup or live service folders or grant keys/network access. Reject junctions/reparse points on the installation and data paths. Choose a separate task name such as `JOSA-952 W5 synthetic restore drill`; if it exists, stop and export its XML and preserve its files before deciding whether to replace it. Do not overwrite unrelated tasks.
2. In Task Scheduler, propose a monthly trigger on day 1 at 10:00 Perth time (verify host time zone); enable run after a missed start, select **Do not start a new instance** on overlap, and set a short execution limit (e.g. 5 minutes). Set **Start in** to the dedicated scratch folder. Use an absolute interpreter path and no elevation. The task action must preserve the exit code and capture stdout to a new local timestamped receipt (e.g. an operator-reviewed PowerShell wrapper using `-NoProfile -NonInteractive` with a GUID-suffixed receipt name; capture `$LASTEXITCODE` immediately and `exit` with it). Do not use a remote destination or log secrets. Set local retention for receipts; only inspect or clean abandoned `w5-run-*` directories in that dedicated scratch location after confirming no run is active.
3. Before enabling the monthly trigger, run the same action under the intended identity and validate a fresh receipt: `scope=synthetic_only`, `status=passed`, `reached_level=L3`, both hash matches `true`, and `2/2` files. Confirm no leftover scratch and check Task Scheduler registered the intended next run. For monthly monitoring, require a fresh receipt and a successful task result; silence, stale receipts and unsuccessful launches are not proof. No task registration or scheduler verification took place in staging.
4. **Undo in one step:** disable the dedicated scheduled task to stop future runs. If a replacement was authorised, restore the prior XML and code as a matched set before re-enabling; otherwise unregister the new task when no run is active. Keep synthetic receipts for review. No restore rollback against live data is needed or permitted.

Focused regression test from the repo root: `python -B -m unittest discover -s pc/scripts -p test_w5_restore_drill.py`.
