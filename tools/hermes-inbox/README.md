# Hermes PC inbox recovery

Generate review candidates from copies of the exact installed scripts.

    python -B generate.py <source-snapshots> <new-candidate-directory>
    python -B -m unittest -v

The generator checks both source hashes before creating the candidate directory. The source snapshots contain host-specific code and stay outside this repository.

An intent or claim that remains unlaunched for ten minutes becomes eligible for a hash-checked return to `new/` on the next poll. The poll logs the reason after the return is verified. A worker with an uncertain launch remains held. Receipt delivery resumes without launching the worker. The legacy cleanup shares the inbox lock, requires a complete JSON response, and skips requests owned by V3.

An archived delivery failure can have both a report and a receipt already on the PC. The old archive recorded only the attempt count. New failures record their last transport stage and exit code. After reviewing the exact archive and confirming the plan is still admitted, an operator can run the installed candidate with:

    /opt/data/scripts/pc_inbox.sh --v3-reconcile-delivered <exact-request-filename>

This takes the inbox lock, requires an idle journal, and verifies the report, receipt and request hashes before retiring the original to the terminal directory as a `.request` file. It retains the archive and logs the verified retirement. A missing file, mismatch, expired admission or ambiguous archive stops the operation. Leave old delivery failures held for review if admission has expired.

## Cleanup turn

The poll holds the shared lock for up to 270 of every 300 seconds, and the cleanup used to try it once. `cleanup_turn.py` patches a copy of the installed `inbox_unwedge.py` so that it waits up to 285 seconds for the gap between two polls. The lock, the 15-minute minimum age and the new worker's own ten-minute return are unchanged. While the cleanup holds the lock, one poll can be skipped, as before.

    python -B cleanup_turn.py <copy-of-inbox_unwedge.py> <new-candidate-file>
    HERMES_INBOX_CLEANUP=<copy-of-inbox_unwedge.py> python -B -m unittest -v test_cleanup_turn

## Signed deployment and undo

Review both exact candidate diffs. Save permission-preserving baseline copies, and stage the forward and reverse bundles under `/opt/data/cache/scratch`. A native bundle is a JSON list with one `path`, `before`, `after` and `source` per file. Use destination paths relative to `/opt/data`, and keep each candidate or backup beside its corresponding manifest. Bind approval to the exact manifest SHA-256. The installed `scripts/pc_inbox.sh` is guarded, so use the native signed Apply guard proof for the bundle.

    /opt/hermes/.venv/bin/python -B /opt/data/scripts/preflight_rollback.py apply-bundle "$task_id" "$manifest" --expect-sha "$manifest_sha" --operator-proof - < "$approved_record"

Use the matching native message ID if the approved Apply guard proof is already recorded there. Verify live candidate hashes, syntax, and inbox cron health before confirmation. While the bundle is pending, undo it with one command.

    /opt/hermes/.venv/bin/python -B /opt/data/scripts/preflight_rollback.py abandon "$task_id"

After confirmation, run the same `apply-bundle` command with the reviewed reverse manifest, its own task ID, hash and exact signed approval. The reverse manifest expects the candidate hashes and restores the saved baseline hashes. Preserve concurrent drift for review.
