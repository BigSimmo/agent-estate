# Backup gate

Proves each backup **format** can be restored and opened. Uses only made-up data and throwaway keys created in a
temp folder; never reads real backups, keys, secrets or the network.

```
node pc/scripts/backup-gate/run.mjs [--only a,b] [--out tile.json] [--strict] [--timeout-ms 120000] [--post https://edge.joshsimpson.me/api/backup-gate]
node --test pc/scripts/backup-gate/test-run.mjs pc/scripts/backup-gate/lib/test-*.mjs pc/scripts/backup-gate/kinds/test-*.mjs
```

Prints one JSON line `{checkedAt, ok, passed, failed, skipped, kinds}`; exit 0 if `ok`. `--strict` counts skipped as failure.
`--out` writes the same JSON for a dashboard tile.
`--post <https url>` sends the report to the hub (Bearer token from env `EDGE_HUB_TOKEN`, never printed; reasons cut to 160 chars, max 20 kinds). Exit 3 if the post fails; the JSON is still printed.

## Kind interface (`kinds/<name>.mjs`, files starting `test-` are ignored)

```js
export async function check({ tmpDir })  // -> { kind, ok, files, msElapsed, skipped?, reason? }
```

- `tmpDir` is fresh per kind and always removed by the runner (after the child exits, also after a kill).
- Each kind runs in its own child process (`node kind.mjs <tmpDir>`); on `--timeout-ms` it is killed and reported `ok:false, reason: "timeout after N ms"`. Kinds end with `await runDirect(import.meta.url, check)`; `spawnSync` calls should carry their own `timeout`.
- Child env for the producer/git is minimal (PATH, SystemRoot, TEMP, HOME, ComSpec etc. only; never tokens).
- `--only` with an unknown name, or zero kinds selected/discovered, is `ok:false` (exit 1); bad arguments (`--only` without value, non-positive `--timeout-ms`) exit 2.
- Tool missing => `{ ok: true, skipped: true, reason }`, never a throw (a throw becomes `ok:false`).
- Never touch real data. Running a kind file directly prints its JSON.

## Kinds

- `ocenc` — Hermes/OpenClaw Cloud (OCBK1 -> gzip -> AES-256-GCM -> RSA-OAEP wrap -> OCENC1 -> base64 armor). Runs the
  real `openclaw-backup.mjs` (found via `OCENC_PRODUCER`, else `~/openclaw-backups-enc/tools/openclaw-backup.mjs`, else `/home/user/openclaw-backups-enc/...`) with a throwaway RSA key and
  restores with `lib/ocenc-decrypt.mjs`; also checks that a tampered byte is rejected.
- `git-bundle` (reports as `wardflow-bundle`) — `git bundle create/verify`, clone, compare heads and file hashes.

## Real-backup drill (`real-drill.mjs`)

Dry run by default: lists the newest real backup per kind (Paperclip `.age`, Hermes/OpenClaw `.enc`, BrowserNode `.ocbackup`, Ward Flow `.bundle`) with name, age and size; writes nothing.
`--apply` restores each into a fresh temp folder (always wiped), counts files, and prints the same JSON shape as `run.mjs` (counts only, generic reasons). Keys only via `agentvault run` env (`DRILL_AGE_IDENTITY`, `DRILL_OCENC_PRIVATE_KEY`, `DRILL_BROWSERNODE_PASSPHRASE`); never written to disk or logged.

```
node pc/scripts/backup-gate/real-drill.mjs --config drill.json            # dry run; {"paperclip":DIR,"ocenc":DIR,"browsernode":DIR,"wardflow":DIR}
agentvault run -- node pc/scripts/backup-gate/real-drill.mjs --config drill.json --apply
```

### Posting the result: `--post`

`real-drill.mjs --apply --post https://edge.joshsimpson.me/api/backup-gate [--out FILE]` sends a counts-only result to the hub (Bearer token from env `EDGE_HUB_TOKEN`, supplied by `agentvault run`). `--post` is refused without `--apply` (a dry run restores nothing). The JSON is printed and `--out` written first; exit 3 if the post fails. Kinds are renamed `real-paperclip`, `real-ocenc`, `real-browsernode`, `real-wardflow-bundle`; backup names, ages and sizes are never sent.
**Caveat:** the hub keeps one latest result (`backup-gate:latest`), so a real-drill post overwrites the synthetic gate's result and vice versa. A separate "real drill" tile needs a hub change (second KV key chosen by the `real-` kind prefix or the body's `source: "real-drill"` field, which the hub currently drops).

### Monthly real drill (`install-monthly-drill.ps1`)

```
powershell -File pc\scripts\backup-gate\install-monthly-drill.ps1                    # same as -WhatIf: prints what it would register
powershell -File pc\scripts\backup-gate\install-monthly-drill.ps1 -Install           # registers "Estate monthly real restore drill"
powershell -File pc\scripts\backup-gate\install-monthly-drill.ps1 -Undo              # removes only that task
```
Options: `-ConfigPath` (drill.json, default `%LOCALAPPDATA%\estate-drill\drill.json`), `-ReceiptDir` (default `%LOCALAPPDATA%\estate-drill\receipts`), `-RepoPath`. Runs day 1 of each month at 10:00 local time (the PC must be on Perth time; the installer warns otherwise), as the current user, not elevated, run-when-missed, one instance, 30 minute limit. `monthly-drill-wrapper.ps1` runs `agentvault run -- node real-drill.mjs --config ... --apply --post ... --out <receipts>\real-drill-<time>-<guid>.json` and exits with its code (0 ok, 1 restore failed, 3 post failed, 127 tool missing). `-Install` refuses if the task already exists; use `-Undo` first. The scripts hold no secrets.

### Sandbox kit (`sandbox-drill/`)

A Windows Sandbox config plus script for a clean-machine drill with typed-in keys. See `sandbox-drill/README.md`. Its download fingerprints for MinGit and age are `FILL-ME` until pinned, and the script refuses to run until they are.
