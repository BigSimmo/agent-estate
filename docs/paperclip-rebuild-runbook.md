# Rebuild Paperclip from R2

_Last updated: 2026-12-20 by Claude. Last checked: 2027-01-01 by Claude (partly: live version)._

This is the recovery drill record for JOSA-977. The drill uses the existing PC and a temporary WSL namespace, with no new compute or standby. The production VM is outside the drill. Query the existing Paperclip API only for read-only comparison counts.

## Select and time the backup

- Record UTC and start a timer before downloading the backup. Record when the restored service and count checks finish. Record cleanup separately.
- Use the R2 freshness check to identify the newest object. Independently list `daily/` with the existing read-only Paperclip R2 credential and sort the daily archives by upload time.
- Download that single object with its listed ETag as a precondition. Verify its byte count against the listing and record a local SHA-256. Keep only ciphertext outside the scratch environment.
- Inject the agent recovery identity from Agent API Keys. Pass it to `age --decrypt -i -` over standard input with the archive path as the input file. Check the age exit status and consume the complete authenticated stream. Keep the identity out of files, command arguments and logs.

## Isolate the scratch restore

Verify the scratch environment has a private network namespace before exposing it to the decrypted archive. Keep the database, restored files and logs on a temporary memory-backed mount. Stage dependencies before data is exposed. Use a private PostgreSQL socket and loopback-only Paperclip health checks. Keep production runners and tunnels disconnected.

## Drill checkpoint

- Work began at 2026-12-19 10:02:44 UTC (18:02:44 AWST).
- The read-only R2 monitor identified `daily/paperclip-cloud-20261219-155821.tar.gz.age` at 80,107,852 bytes, uploaded at 07:59:42 UTC.
- Docker Desktop returned an unavailable daemon. WSL accepted a test namespace with no default route.

## Archive verification

The R2 listing and download matched by ETag and size. The encrypted file's SHA-256 was `792db3e1ace741477bcdeba280b25fe466f8c52b8b858b81958ce97ecd3e2ed3`. The agent identity authenticated the complete stream (age exit 0). The gzip tar contained an 84,849,685-byte `paperclip.pgdump` with the PostgreSQL custom-format signature and an `instance/` tree. This check streamed the data through memory. It created no decrypted output file.

## Restore checkpoint

The dump was produced by PostgreSQL 16.16. The first database restore into an isolated PostgreSQL 18.3 cluster completed with `pg_restore --exit-on-error --no-owner --no-privileges` (exit 0). The restored database returned 14 projects, 41 agents, and 948 tasks across all database rows. The latest restored task was created at 07:53:35 UTC. These are storage counts. The live API presented a different view, so the comparison needs a common scope before it can pass.

The first app launch raced package extraction and failed to resolve a module. The runtime needs Node 24 and a completed, locked install before boot.

## Restore the database and application

1. Stage the runtime before opening the backup. This drill used Ubuntu under WSL, Bubblewrap, Node 24.15.0, Paperclip server 2026.1214.0 and PostgreSQL 18.3. Install the exact Paperclip package in a disposable directory with `npm install --save-exact @paperclipai/server@2026.1214.0`. Wait for the install to exit successfully and its lockfile to exist. Keep the package tree read-only once mounted into the scratch namespace.
2. Launch Bubblewrap with `--unshare-all --die-with-parent --new-session --clearenv`. Bind the Linux system binaries, staged runtime and recovery code read-only. Supply `--proc /proc --dev /dev --tmpfs /tmp --tmpfs /scratch`. Check that `ip -o link show` lists only loopback, `ip route show` is empty, `stat -f -c %T /scratch` reports `tmpfs`, and the host drive is absent. Keep the dump, instance data, database, sockets and app logs under `/scratch`.
3. Feed the authenticated age stream into the namespace. Extract only regular files and directories under `instance/` plus the root file `paperclip.pgdump`. Reject absolute paths, parent traversal and links. Consume the complete gzip stream and check the age exit status.
4. Initialize an empty PostgreSQL cluster with `initdb -D /scratch/pg -U drill -A trust --no-locale --encoding=UTF8`. Trust authentication here is confined to this disposable namespace. Start it on `127.0.0.1:55432` with its socket under `/scratch/socket`. Create an empty database named `paperclip` and inspect the dump with `pg_restore -l`. Run `pg_restore --jobs=3 --exit-on-error --no-owner --no-privileges -h /scratch/socket -p 55432 -U drill -d paperclip /scratch/backup/paperclip.pgdump`.
5. Count projects, agents and issues for the matching company before app startup. Compare against the existing Paperclip API. Paginate tasks to the last page, deduplicate by ID, account for agent termination and keep the snapshot and live timestamps. Check returned live project and non-terminated agent IDs individually.
6. Boot the server from its installed `dist/index.js` with a fresh `PAPERCLIP_HOME` and drill config path. Point `DATABASE_URL` at the scratch cluster and `PAPERCLIP_STORAGE_LOCAL_DIR` at the restored instance's local storage. Use `HOST=127.0.0.1`, `PORT=55433`, local-trusted mode and `HEARTBEAT_SCHEDULER_ENABLED=false`. Leave the production environment, tunnels and workers out of the scratch runtime. The packaged server refused to start against the dump with migrations disabled. If using this pinned package, run its built-in migrations with `PAPERCLIP_MIGRATION_AUTO_APPLY=true` only inside the isolated namespace.
7. Require HTTP 200 from `/api/health` and a database-backed API read at `/api/companies`. Recheck counts after startup. Record the time when those checks finish. Stop the scratch app and PostgreSQL, exit the namespace to release the tmpfs, then remove the run's exact staging paths and verify they are absent.

## Drill result on 19 December 2026

- Started at 18:02:44 AWST (10:02:44 UTC). The restored application and final count checks finished at 18:19:23 AWST (10:19:23 UTC). Elapsed time was **16.65 minutes**, including dependency staging and startup diagnosis.
- PostgreSQL restore, archive authentication and the final scratch process all exited 0. Paperclip 2026.1214.0 returned HTTP 200 from both `/api/health` and `/api/companies`. Health reported `ok` in local-trusted mode. The installed dependency lockfile's SHA-256 was `55cf02427889fd46d97ef0a9a8f0ad1bdc068e51fd313aa7d68d46695dd848e3`.
- Both the restore and the live board returned 14 JOSA projects and 10 non-terminated agents. All 24 IDs matched. The restored JOSA database also contained 30 terminated agents. The counts were unchanged after scratch migrations.
- The restore returned 948 JOSA tasks. The paginated live board returned 985 unique tasks during the drill. The 39 live tasks created after the backup upload were absent from the restore, as expected. The live board returned 946 tasks created by upload time, two fewer than the restored count. The exact live task-count criterion failed.
- The app and database exited, releasing the plaintext tmpfs. The WSL staging directory was removed and verified absent. Windows policy rejected permanent deletion of the staging folder. Its encrypted download and temporary control files went to the Recycle Bin, and the active staging path was verified absent at 18:20:29 AWST. No new resources were provisioned. The live VM was accessed only indirectly through read-only queries to the existing Paperclip API for comparison.
