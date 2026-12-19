# Rebuild Paperclip from R2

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
- Restore, app boot, count comparison and cleanup are pending in this checkpoint.

## Archive verification

The R2 listing and download matched by ETag and size. The encrypted file's SHA-256 was `792db3e1ace741477bcdeba280b25fe466f8c52b8b858b81958ce97ecd3e2ed3`. The agent identity authenticated the complete stream (age exit 0). The gzip tar contained an 84,849,685-byte `paperclip.pgdump` with the PostgreSQL custom-format signature and an `instance/` tree. This check streamed the data through memory. It created no decrypted output file.

## Restore checkpoint

The dump was produced by PostgreSQL 16.16. The first database restore into an isolated PostgreSQL 18.3 cluster completed with `pg_restore --exit-on-error --no-owner --no-privileges` (exit 0). The restored database returned 14 projects, 41 agents, and 948 tasks across all database rows. The latest restored task was created at 07:53:35 UTC. These are storage counts. The live API presented a different view, so the comparison needs a common scope before it can pass.

The first app launch raced package extraction and failed to resolve a module. The runtime needs Node 24 and a completed, locked install before boot.
