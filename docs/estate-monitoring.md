# Estate Monitoring, Backups, Filter Health, Renewals & Orphan-Run Drain

_Last updated: 2026-12-30 by an agent. Last checked: 2027-01-01 by Claude (partly: timers and live state)._

Runbook covering the five Milestone M4 operational checks (F9–F13). All systemd unit examples below are **templates only** and are not enabled live by this repository.

## 1. Backup SHA-256 sidecars & freshness verifier (F9)

### Nightly R2 backup (`vm/scripts/backup-to-r2.sh`)

After encrypting `paperclip-cloud-<TIMESTAMP>.tar.gz.age`, the script:

1. Computes `sha256sum` and writes `${ENCRYPTED_NAME}.sha256` in standard `<hex>  <filename>` format.
2. Uploads both the encrypted archive and `.sha256` sidecar to `${R2_REMOTE}:${R2_BUCKET}/daily/` using `--retries 5 --low-level-retries 10 --retries-sleep 10s`.
3. Verifies remote object byte size, `age-encryption.org/v1` header, and remote sidecar SHA-256 + filename match.
4. Includes `"sha256":"<hex>"` in the optional dead-man heartbeat JSON payload.

### Multi-target verifier (`vm/services/paperclip-backup-verify.mjs`)

Checks the newest artifact on each target (`r2`, `drive`, `pc_mirror`) against:

- `maxAgeHours` (default `26`, env `BACKUP_VERIFY_MAX_AGE_HOURS`)
- `minBytes` (default `1`, env `BACKUP_VERIFY_MIN_BYTES`)
- `<artifact>.sha256` presence, filename match, and constant-time SHA-256 match

Statuses: `ok`, `stale`, `missing_sidecar`, `hash_mismatch`, `missing`, `too_small`. Exits `0` if every required target is `ok`, `1` otherwise, `2` on invalid arguments.

```bash
# Offline manifest check
node vm/services/paperclip-backup-verify.mjs --manifest /etc/paperclip/backup-targets.json --report-hub

# Explicit directory checks
node vm/services/paperclip-backup-verify.mjs \
  --r2-dir /var/backups/paperclip/r2/daily \
  --drive-dir /var/backups/paperclip/drive \
  --pc-mirror-dir /var/backups/paperclip/pc-mirror/daily \
  --max-age-hours 26 --min-bytes 1024 --report-hub
```

Optional `--report-hub` posts to Edge Hub `/api/checkin` as `agent: "paperclip-backup-verify"` (`kind: "service"`, `note <= 200`, `redirect: "error"`, 5 s timeout) using `EDGE_HUB_CHECKIN_URL` and `EDGE_HUB_CHECKIN_KEY` (or `EDGE_HUB_CHECKIN_KEY_FILE`, default `/run/paperclip-secrets/edge-hub-checkin.key`).

#### Remediation

- `missing`: verify sync job (`backup-to-r2.sh`, Drive copy, or `pc/scripts/pull-r2-backup-pc.ps1`) and mount/path permissions.
- `stale`: inspect nightly timer/scheduler logs and dead-man heartbeat receipts; re-run the failing backup job.
- `missing_sidecar`: re-run upload for the missing `.sha256` file; confirm the host runs the updated `backup-to-r2.sh`.
- `hash_mismatch` or `too_small`: treat the archive as corrupt/truncated; do **not** overwrite older good backups, re-run backup generation, and validate restore readiness per [w5-monthly-restore-drill.md](w5-monthly-restore-drill.md).

## 2. Safety-filter switch health monitor (F10)

`vm/services/paperclip-filter-health.mjs` reads `filter-switches.json` **directly** (via `resolveSwitchesPath()` from `vm/services/filter-switches.mjs`, bypassing `readSwitches()` fallback masking) so missing, corrupt, or tampered files are detected even for hardline switches forced `true` in memory.

- **Always required `true` in the raw file** (fail / exit `1` if `false` or non-boolean):
  - `mail_wa_health_draft_only` (hardline)
  - `outbound_secret_filter` (hardline)
  - `memory_patient_filter`
  - `documents_cloud_privacy_gate`
- **Paperclip switches** (`paperclip_privacy_filter`, `paperclip_secret_filter`, `paperclip_upload_scan`):
  - Per Josh #12 (23 Dec 2026), `false` is intentional and reported as `intentional_off_per_josh_12`.
  - Pass `--require-paperclip-filters` or set `PAPERCLIP_REQUIRE_FILTERS=1` to fail (exit `1`) if any `paperclip_*` switch is `false`.

```bash
node vm/services/paperclip-filter-health.mjs --path /etc/paperclip/filter-switches.json --json --report-hub
```

Optional `--report-hub` posts to Edge Hub `/api/checkin` as `agent: "paperclip-filter-health"` (`kind: "service"`, `note <= 200`, `redirect: "error"`, 5 s timeout).

#### Remediation

- `missing` / `corrupt`: restore the approved JSON object to `/etc/paperclip/filter-switches.json` (`0644`, valid UTF-8 JSON object) and re-run with `--json`.
- Hardline/core filter `false`: investigate who modified the file, restore the four required switches to `true`, and audit recent guard logs.
- `paperclip_*` `required_but_off`: only enable after confirming Josh has superseded #12.

## 3. Registry `renewOn` overdue enforcement (F11)

`registry/check_renewals.py` scans active (non-retired) entries in `registry/{connections,credentials,renewals}/*.json` for `renewOn` (`YYYY-MM-DD`) and classifies each entry as `overdue` (`< as_of`), `due_today` (`== as_of`), `due_soon` (`<= warn_days`, default `14`), `ok`, or `no_renew_on`. Personal/billing records in `registry/renewals/*.json` currently track `expiresOn` rather than `renewOn` and are counted cleanly under `no_renew_on`.

In public Markdown output, credential entries are reported as **aggregate counts and owner breakdown only** (never credential names or vault IDs).

```bash
python3 -B registry/check_renewals.py --as-of 2026-12-30 --format markdown
python3 -B registry/check_renewals.py --as-of 2026-12-30 --format json --fail-on-overdue
```

`registry/weekly.sh` writes `renewals_overdue.json` and `renewals_overdue.md`, records `renewals_overdue: exit <rc>` and `renewals_overdue_count: <n>` in `summary.txt`, and exits nonzero only when `FAIL_ON_OVERDUE_RENEWALS=1` (or `gate.py` failed). `.github/workflows/registry-weekly.yml` appends `renewals_overdue.md` to `$GITHUB_STEP_SUMMARY`.

#### Remediation

- Rotate or verify each overdue connection/credential with its recorded owner, update `renewOn` (and `checkedOn`) in its registry JSON via PR, and re-run `registry/check_renewals.py --fail-on-overdue`.

## 4. Composio & parallel-search connector probes (F12)

`vm/services/connector-probes.mjs` checks:

- **Composio** (`COMPOSIO_MCP_URL`, default `https://connect.composio.dev/mcp`, bearer `COMPOSIO_API_KEY`): JSON-RPC `initialize` (captures `mcp-session-id` if present, supports JSON and SSE) followed by `tools/list`. Key type (`ck_` vs `ak_`) is classified in memory only as `consumer`, `api_key`, `unknown`, or `missing`.
- **parallel-search** (`PARALLEL_SEARCH_PROBE_URL`, bearer `PARALLEL_SEARCH_API_KEY`, optional `PARALLEL_SEARCH_PROBE_METHOD` defaulting to `GET`).

Missing configuration reports `status: "unconfigured"` (`ok: false`, never fake-ok). All outputs, errors, and `--report-hub` check-in notes (`agent: "connector-probes"`) pass through `redactText()` / `redactValue()` to strip raw configured secrets, `Bearer` headers, `ck_*`/`ak_*`/`sk-*`/`ps_*` tokens, and long opaque strings.

```bash
node vm/services/connector-probes.mjs --report-hub
node vm/services/connector-probes.mjs --require-configured --report-hub
```

#### Remediation

- `unconfigured`: supply missing env vars via the secret store (never commit keys or paste them into logs/notes).
- Composio `HTTP_401` / `HTTP_403`: verify whether the service requires an `api_key` vs `consumer` key and rotate in 1Password.
- `TIMEOUT` / `HTTP_5xx`: check upstream status and network egress rules; avoid printing request headers or bodies when debugging.

## 5. Pre-restart orphan/unknown run drain (F13)

`vm/scripts/orphan-run-drain.mjs` prepares the lease sidecar for a clean restart. It is **dry-run by default** and enforces loopback-only sidecar URLs (`127.0.0.1`, `localhost`, `[::1]`, `::1`, no embedded userinfo) so `PAPERCLIP_WORKER_TOKEN` never leaves the host.

1. Reads `GET /worker-leases/drain-readiness` and `GET /worker-leases/status`.
2. Optionally reads the SQLite run ledger read-only (`--ledger <path>` via Node 24 `node:sqlite`) to find `runs.status IS NULL` rows not present in `activeLeases` or `adoptable_runs`. Because `paperclip-lease-sidecar.mjs` stores `sha256(runId)` in `runs.id`, hashed rows are flagged in `hashedLedgerIds` and require explicit raw IDs via `--run-ids`.
3. Never settles any run present in `activeLeases`.
4. With `--apply`, calls `POST /admin/settle-orphan-run` with `{ "runId": "<id>", "apply": true }` only for eligible non-active orphans, then re-queries `GET /worker-leases/drain-readiness` and exits `0` only when `sidecarIdle === true && unknownRuns === 0`.

```bash
# Dry-run (zero POST requests)
PAPERCLIP_WORKER_TOKEN=... node vm/scripts/orphan-run-drain.mjs \
  --sidecar-url http://127.0.0.1:3102 \
  --ledger /var/lib/paperclip-sidecar/state.json.runs.sqlite

# Targeted settlement after confirming failed board receipts
PAPERCLIP_WORKER_TOKEN=... node vm/scripts/orphan-run-drain.mjs \
  --sidecar-url http://127.0.0.1:3102 \
  --run-ids run-id-1,run-id-2 --apply
```

#### Remediation

- `activeLeases > 0`: wait for active jobs to complete (do not force-settle active leases).
- `hashedLedgerCount > 0`: look up the corresponding raw `runId` values from Paperclip board heartbeat runs and pass them via `--run-ids`.
- `board_run_too_recent` / `board_run_not_failed`: wait for the run to terminate and age past the sidecar's orphan settlement window, then re-run dry-run first.
- `estop_active`: clear ESTOP only through the documented root-only procedure before retrying.

## Example systemd timers (runbook templates — NOT installed)

```ini
# /etc/systemd/system/paperclip-backup-verify.service
[Unit]
Description=Verify backup freshness and SHA-256 sidecars
After=network-online.target

[Service]
Type=oneshot
EnvironmentFile=/etc/paperclip/monitoring.env
ExecStart=/usr/bin/node /opt/paperclip/services/paperclip-backup-verify.mjs --manifest /etc/paperclip/backup-targets.json --report-hub
User=paperclip-auto
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
```

```ini
# /etc/systemd/system/paperclip-backup-verify.timer
[Unit]
Description=Daily backup verification (after 04:15 AWST mirror pull)

[Timer]
OnCalendar=*-*-* 05:30:00 Australia/Perth
RandomizedDelaySec=300
Persistent=true

[Install]
WantedBy=timers.target
```

```ini
# /etc/systemd/system/paperclip-filter-health.service
[Unit]
Description=Check raw filter-switches.json health

[Service]
Type=oneshot
EnvironmentFile=/etc/paperclip/monitoring.env
Environment=JOSH_FILTER_SWITCHES_PATH=/etc/paperclip/filter-switches.json
ExecStart=/usr/bin/node /opt/paperclip/services/paperclip-filter-health.mjs --json --report-hub
User=paperclip-auto
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
```

```ini
# /etc/systemd/system/paperclip-filter-health.timer
[Unit]
Description=Hourly safety-filter switch health check

[Timer]
OnCalendar=hourly
RandomizedDelaySec=120
Persistent=true

[Install]
WantedBy=timers.target
```

```ini
# /etc/systemd/system/connector-probes.service
[Unit]
Description=Probe Composio and parallel-search connectors
After=network-online.target

[Service]
Type=oneshot
EnvironmentFile=/etc/paperclip/connector-probes.env
ExecStart=/usr/bin/node /opt/paperclip/services/connector-probes.mjs --report-hub
User=paperclip-auto
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
```

```ini
# /etc/systemd/system/connector-probes.timer
[Unit]
Description=Hourly connector health probes

[Timer]
OnCalendar=hourly
RandomizedDelaySec=180
Persistent=true

[Install]
WantedBy=timers.target
```
