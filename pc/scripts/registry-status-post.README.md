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

It also sends `jobs`, which the hub's job list uses: for each scheduled task outside Windows' own folder, its name, last run time, `ok` / `failed` / `running` / `never`, and whether it is switched off. Nothing else about a task is read or sent: no path, argument or message. If the tasks can't be read, the registry view is still posted.

`ok` = listed item is not stale and not expiring within 14 days. `warn` = stale or expiring within 14 days. `fail` = `expiresOn` is before `generatedAt`.

## Dry run and `--apply`

Default is a dry run: it runs `python registry/build.py status` and reads stdout, prints the JSON body, and sends nothing. It does not rewrite `registry/views/status.json`. `--apply` writes that file, then posts.

```
node pc/scripts/registry-status-post.mjs
node pc/scripts/registry-status-post.mjs --apply
```

Options: `--url` (or env `EDGE_HUB_REGISTRY_STATUS_URL`), `--repo`. `--apply` attaches the bearer only to `https://edge.joshsimpson.me/api/registry-status`. Tests inject the transport instead of pointing the live poster at another host.

Exit codes: `0` ok, `2` bad arguments, `3` hub down, timeout or refused, `4` ESTOP, `5` registry build or payload invalid, `6` token missing on `--apply`.

A timeout waits 10 seconds. Only transient failures (timeout, unreachable, 408, 429, 5xx) are retried once. 401/403 are not retried. ESTOP is checked again before each POST. If ESTOP appears after the first attempt, the retry is skipped and the log says the first POST may already have reached the hub.

## Token (Credential Manager)

On `--apply` the script reads the token in this order and never prints it:

1. env `EDGE_HUB_TOKEN` (same as `pc-health-metrics.mjs`)
2. first line of the file named by `EDGE_HUB_TOKEN_FILE` (same as `pc-health-metrics.mjs`)
3. the existing Windows Credential Manager entry `HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN`

Do not create a new key or token. Do not put the token on the scheduled task command line.

## ESTOP

The script stops when the ESTOP marker is present and not owner-released (`active: false`). Lookup or read failures fail closed. An expired timestamp does not clear the stop. Exit `4`.

Default path: `%LOCALAPPDATA%\hermes\ESTOP`. Override with env `HERMES_ESTOP_PATH`, or set `LOCALAPPDATA` in tests.

## Install the daily task

User-level, hidden, daily at 07:40, `MultipleInstances = IgnoreNew`. Dry run unless `-Apply`. An existing task of the same name in the root task folder keeps its definition.

```
pwsh -File pc/scripts/install-registry-status-task.ps1
pwsh -File pc/scripts/install-registry-status-task.ps1 -Apply
```

The task runs `node pc/scripts/registry-status-post.mjs --apply --repo <RepoPath>` from that checkout. Node and Python must be on PATH for that user.

The installer registers the task disabled, exports its definition, saves and verifies an undo receipt under `%LOCALAPPDATA%\AgentEstate\RegistryStatusUndo`, and rechecks the disabled definition. Wait for the verified receipt location. Run its disabled verification command, then turn on **View → Show Hidden Tasks** in Task Scheduler, inspect the matching task in the root of Task Scheduler Library, and choose **Enable**. Leave the task disabled if registration or verification fails.

## Manual removal

Run the receipt's verification command for the task's current enabled state. It checks the ownership marker, action and full exported definition. If it reports a match, inspect the matching task in the root of Task Scheduler Library and choose **Delete**. Stop if the check fails or the task has changed since the check.

Windows Task Scheduler enables and deletes tasks by path. The installer leaves both actions to the operator because the scheduler cannot make either action conditional on the verified definition.

## Tests

```
node --test pc/scripts/registry-status-post.test.mjs
```

Made-up tokens and a stub hub only. No real Credential Manager read, no live hub call.
