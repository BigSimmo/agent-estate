# Registry status poster (F6)

`registry-status-post.mjs` rebuilds the compact registry status view and posts it to the edge hub so the expiry radar can show counts and items that expire within 30 days.

The live route is `POST https://edge.joshsimpson.me/api/registry-status` (edge host only, not `hub.joshsimpson.me`). Auth is the same Bearer token as `/api/checkin`. The body must stay within 256 KB.

This change only adds the source. Installing the scheduled task on the PC is a separate step.

## What it sends

Required hub fields from `registry/views/status.json`:

- `generatedAt` (Perth date `YYYY-MM-DD` from `python registry/build.py status`)
- `counts`: `total`, `expiring30`, `expiring14`, `expired`, `retired`, `stale`
- `items`: `id`, `kind`, `owner`, `expectedVersion`, `expiresOn`, `checkedOn`, `stale`

The hub ignores extra top-level keys. The poster also sends `repoCommit`, `summary` (`ok` / `warn` / `fail` over listed items), `source` and `scriptVersion`. Credentials stay counted and unlisted, matching `build.py`. No patient details.

`ok` = listed item is not stale and not expiring within 14 days. `warn` = stale or expiring within 14 days. `fail` = `expiresOn` is before `generatedAt`.

## Dry run and `--apply`

Default is a dry run: it still runs `python registry/build.py status --output registry/views/status.json`, prints the JSON body, and sends nothing.

```
node pc/scripts/registry-status-post.mjs
node pc/scripts/registry-status-post.mjs --apply
```

Options: `--url` (or env `EDGE_HUB_REGISTRY_STATUS_URL`), `--repo`. The URL must be https, except `http://127.0.0.1` or `http://localhost` for local tests.

Exit codes: `0` ok, `2` bad arguments, `3` hub down, timeout or refused, `4` ESTOP, `5` registry build or payload invalid, `6` token missing on `--apply`.

A timeout waits 10 seconds, retries once, then exits `3` with a short line. It does not print a stack trace. ESTOP is checked again before each POST, including the retry.

## Token (Credential Manager)

On `--apply` the script reads the token in this order and never prints it:

1. env `EDGE_HUB_TOKEN` (same as `pc-health-metrics.mjs`)
2. first line of the file named by `EDGE_HUB_TOKEN_FILE` (same as `pc-health-metrics.mjs`)
3. the existing Windows Credential Manager entry `HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN`

Do not create a new key or token. Do not put the token on the scheduled task command line.

## ESTOP

If the ESTOP marker exists, the script stops immediately, builds nothing extra after the check, posts nothing, and exits `4`.

Default path: `%LOCALAPPDATA%\hermes\ESTOP`. Override with env `HERMES_ESTOP_PATH`, or set `LOCALAPPDATA` in tests.

## Install the daily task

User-level, hidden, daily at 07:40, `MultipleInstances = IgnoreNew`. Dry run unless `-Apply`.

```
pwsh -File pc/scripts/install-registry-status-task.ps1
pwsh -File pc/scripts/install-registry-status-task.ps1 -Apply
```

The task runs `node pc/scripts/registry-status-post.mjs --apply --repo <RepoPath>` from that checkout. Node and Python must be on PATH for that user.

## Uninstall (one-step undo)

```
pwsh -File pc/scripts/install-registry-status-task.ps1 -Uninstall -Apply
```

That removes only `Estate_Registry_Status_Daily`. The poster script and the hub's last stored view are left as they are.

## Tests

```
node --test pc/scripts/registry-status-post.test.mjs
```

Made-up tokens and a stub hub only. No real Credential Manager read, no live hub call.
