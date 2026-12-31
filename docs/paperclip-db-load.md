# Paperclip database load

These jobs are staged in this repository. Merging does not install them, and none of them restart Postgres or Paperclip.

Paperclip 2026.1117.0 already defines indexes for the usual `issues`, `activity_log` and `heartbeat_runs` filters. Several of those migrations use `CREATE INDEX` without `IF NOT EXISTS`. Creating the same official name ourselves would make a later Paperclip upgrade fail.

## Hot indexes (`vm/scripts/paperclip-db-hot-indexes.mjs`)

Dry-run is the default. It lists official hot indexes that are missing, and the `estate_*` indexes it would create with `CREATE INDEX CONCURRENTLY`.

- `estate_heartbeat_runs_ctx_recovery_action_created_idx` serves Paperclip's recovery check, which asks for the newest run with a given `context_snapshot->>'recoveryActionId'`. Measured on 31 Dec 2026 (22:11 to 22:37 AWST): with no matching run it read every run, up to 16.5 s at a time, and was the largest database load in both a quiet spell and a half-hourly sweep. The match to that check is from the code and the index counters; the live statement was cut off before its filter. Paperclip 2026.1221.0 still has no index for it.
- If the official indexes are present, the other new index is `estate_heartbeat_runs_ctx_issue_or_task_created_idx`. Version 2026.1117.0 indexes `context_snapshot->>'issueId'` and `->>'taskId'` separately, so a `coalesce(...)` lookup cannot use either one.
- If an official hot index is missing, the tool creates an `estate_` copy of those columns. It never creates the official name.
Set PGDATABASE explicitly and check the host, database, schema, workload, free space, backup and existing equivalent indexes before applying. Keep other schema changes out of this window. The catalog checks names, tables and validity only. Confirm actual demand from a query plan before selecting one candidate.

Use `--apply --index=NAME` for one planned index. Save the returned OID with the database identity. For undo on the same database, preview `--rollback --index=NAME --oid=OID` and add `--apply` to execute. The OID detects replacements within the same database. It does not prove who created the index. Use only the receipt from this change. A build or drop waits up to 120 seconds for reads that are already open, and gives up after 300 seconds in all; normal reads and writes carry on meanwhile. If it gives up it can leave an invalid index, which the undo removes. If interrupted, inspect the catalog for a partial build before any retry.

## Old run snapshots (`vm/scripts/paperclip-heartbeat-snapshot-retention.mjs`)

Dry-run counts finished runs older than 14 days whose `context_snapshot` is still large, and the bytes those snapshots use. `--apply` replaces each snapshot with the lookup keys `issueId`, `taskId`, `taskKey` and `paperclipIssue.id`, and marks the row `estateRetained`. Run rows stay. `PAPERCLIP_SNAPSHOT_KEEP_DAYS` changes the age.

Undo: restore `heartbeat_runs` from the latest backup. The trim cannot be reversed from the trimmed row.

## Query stats (`vm/scripts/paperclip-pg-stat-statements.mjs`)

`pg_stat_statements` can be created with no restart only when `shared_preload_libraries` already includes it. Otherwise the tool exits and says a restart is required. It never edits Postgres config and never restarts Postgres. A restart belongs only when no Paperclip job or backup is running.

## Session polling

There is no Windows browser poller. A read-only VM log check at 8:33 PM AWST on 30 Dec 2026 counted 544 `GET /api/auth/get-session` calls in 15 minutes:

- 533 came from `127.0.0.1` with no user-agent, from pid 138310, `/opt/paperclip/services/paperclip-guard-proxy.mjs` (`paperclip-guard-proxy.service`).
- 10 came from the Antigravity desktop app (`Antigravity/2.43.1`) with JOSA-1931 open.
- 1 came from `paperclip-estate-readonly-check`.

The guard proxy looks up identity itself: `GET /api/auth/get-session`, then `GET /api/agents/me` if the session is not a user. Results are cached for 10 seconds, keyed by the authorization header and cookie. About 35 lookups a minute across many credentials miss that short cache. That is why the access log shows a steady `get-session` stream from localhost.

This load is not material next to the database scans. About 35 session lookups a minute is small beside about 5.0 million sequential scans of `issues` and `activity_log` sequential scans that have read about 5.7 billion rows. The scans and the large `heartbeat_runs.context_snapshot` reads are the load that matters.

Proposed reduction, not in the guard code, not deployed, and off unless a flag is set:

- Flag, default off: `PAPERCLIP_GUARD_AGENT_ME_FIRST=1`.
- When the request has a bearer token and no session cookie, call `GET /api/agents/me` first and skip `get-session`.
- Keep `get-session` for cookie sessions.
- A longer cache TTL, or a short cache of failed lookups, is a later option. It is not the first change.

Changing the guard proxy needs Josh's own typed words before it ships. This note does not change `paperclip-guard-proxy.mjs`. Do not deploy while a backup or an agent answer is running.

## VM size

The VM has 2 vCPU. Upsizing costs money and is Josh's decision. Do that only if load stays high after the indexes, the snapshot trim, and the separate lease work.
