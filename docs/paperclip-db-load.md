# Paperclip database load

These jobs are staged in this repository. Merging does not install them, and none of them restart Postgres or Paperclip.

Paperclip 2026.1117.0 already defines indexes for the usual `issues`, `activity_log` and `heartbeat_runs` filters. Several of those migrations use `CREATE INDEX` without `IF NOT EXISTS`. Creating the same official name ourselves would make a later Paperclip upgrade fail.

## Hot indexes (`vm/scripts/paperclip-db-hot-indexes.mjs`)

Dry-run is the default. It lists official hot indexes that are missing, and the `estate_*` indexes it would create with `CREATE INDEX CONCURRENTLY`.

- If the official indexes are present, the only new index is `estate_heartbeat_runs_ctx_issue_or_task_created_idx`. Version 2026.1117.0 indexes `context_snapshot->>'issueId'` and `->>'taskId'` separately, so a `coalesce(...)` lookup cannot use either one.
- If an official hot index is missing, the tool creates an `estate_` copy of those columns. It never creates the official name.
- `--apply` creates the planned indexes. `--rollback --apply` drops only `estate_*` indexes.

Undo: `node /opt/paperclip/scripts/paperclip-db-hot-indexes.mjs --rollback --apply`.

## Old run snapshots (`vm/scripts/paperclip-heartbeat-snapshot-retention.mjs`)

Dry-run counts finished runs older than 14 days whose `context_snapshot` is still large, and the bytes those snapshots use. `--apply` replaces each snapshot with the lookup keys `issueId`, `taskId`, `taskKey` and `paperclipIssue.id`, and marks the row `estateRetained`. Run rows stay. `PAPERCLIP_SNAPSHOT_KEEP_DAYS` changes the age.

Undo: restore `heartbeat_runs` from the latest backup. The trim cannot be reversed from the trimmed row.

## Query stats (`vm/scripts/paperclip-pg-stat-statements.mjs`)

`pg_stat_statements` can be created with no restart only when `shared_preload_libraries` already includes it. Otherwise the tool exits and says a restart is required. It never edits Postgres config and never restarts Postgres. A restart belongs outside 20:30-03:30 AWST, and only when no Paperclip job is running.

## Session polling

`GET /api/auth/get-session` is the Paperclip sign-in check. At 8:27 PM AWST on 30 Dec 2026 there was no Paperclip browser tab on Josh's PC. The only Chrome was the Hermes Colab profile, with a Colab notebook and `about:blank`. A Windows browser user-agent therefore does not by itself mean a tab.

The caller has to be named from the VM access log: source IP, user-agent, and the session matched to a user or agent. This cloud checkout cannot read that log. SSH to `paperclip-cloud` closes, and the diagnostics port returns an empty reply. Until that log is read, the process stays unidentified.

Proposed fix, not applied: once the log names the caller, cache a successful `get-session` answer on the VM for about 15 seconds, keyed by a hash of the session cookie, and do not change Josh's PC. The guard proxy already caches its own lookup for 10 seconds, but only for requests that pass through it. Putting a new limit in the guard proxy is a guard change and needs Josh's exact words. Do not deploy between 20:30 and 03:30 AWST.

## VM size

The VM has 2 vCPU. Upsizing costs money and is Josh's decision. Do that only if load stays high after the indexes, the snapshot trim, and the separate lease work.
