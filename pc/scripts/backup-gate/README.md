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
node pc/scripts/backup-gate/real-drill.mjs --config drill.json            # dry run; see config keys below
agentvault run -- node pc/scripts/backup-gate/real-drill.mjs --config drill.json --apply
```

**Config keys** (`--config` JSON; a flag of the same name overrides): `paperclip`, `browsernode`, `wardflow` (one folder each), and for the Hermes/OpenClaw encrypted backups (all use the `ocenc` restore and the same `DRILL_OCENC_PRIVATE_KEY`):
- `hermes` and `openclaw`: one folder each, reported as their own entries `hermes` and `openclaw`. Use these when both Cloud backups live in different folders.
- `ocenc`: a single folder string (as before, reported as `ocenc`) **or** a JSON array of folders (or repeat `--ocenc DIR`), each reported as `ocenc:<folder name>` (a second folder with the same name gets `-2`).
Example: `{"paperclip":"D:\\Backups\\paperclip","hermes":"D:\\Backups\\hermes","openclaw":"D:\\Backups\\openclaw","browsernode":"D:\\Backups\\bn","wardflow":"D:\\Backups\\wf"}`. Each kind restores its folder's newest backup.

**Key format:** `DRILL_OCENC_PRIVATE_KEY` may be a normal multi-line PEM or a PEM flattened onto one line (header, body and footer separated by spaces or nothing); it is re-wrapped at 64 characters before use (`lib/pem.mjs`), for both the OCENC1 and the W5 envelopes. The key is never logged.

**Timeouts:** `--timeout-ms` (default 600000 = 10 minutes) is the limit for each kind and for every child process (`git`, `age`, `tar`) inside it; there is no separate 60 s cap (a `git fsck` on a 126 MB Ward Flow bundle took 62 s). Every child still has a timeout.

### Posting the result: `--post`

`real-drill.mjs --apply --post https://edge.joshsimpson.me/api/backup-gate [--out FILE]` sends a counts-only result to the hub (Bearer token from env `EDGE_HUB_TOKEN`, supplied by `agentvault run`). `--post` is refused without `--apply` (a dry run restores nothing). The JSON is printed and `--out` written first; exit 3 if the post fails. Kinds are renamed `real-paperclip`, `real-ocenc` (or `real-hermes`, `real-openclaw`, `real-ocenc-<folder>`: lowercase letters, digits and hyphens only, max 40 characters, as the hub requires), `real-browsernode`, `real-wardflow-bundle`; backup names, ages and sizes are never sent.
**Caveat:** the hub keeps one latest result (`backup-gate:latest`), so a real-drill post overwrites the synthetic gate's result and vice versa. A separate "real drill" tile needs a hub change (second KV key chosen by the `real-` kind prefix or the body's `source: "real-drill"` field, which the hub currently drops).

### Monthly real drill (`install-monthly-drill.ps1`)

```
powershell -File pc\scripts\backup-gate\install-monthly-drill.ps1                    # same as -WhatIf: prints what it would register
powershell -File pc\scripts\backup-gate\install-monthly-drill.ps1 -Install           # registers "Estate monthly real restore drill"
powershell -File pc\scripts\backup-gate\install-monthly-drill.ps1 -Undo              # removes only that task
```
Options: `-ConfigPath` (drill.json, default `%LOCALAPPDATA%\estate-drill\drill.json`; it should list `hermes` and `openclaw` as above), `-ReceiptDir` (default `%LOCALAPPDATA%\estate-drill\receipts`), `-RepoPath` (default: three folders above the script). Defaults are computed inside the script body so the default preview works in Windows PowerShell 5.1 as well as PowerShell 7 (written for 5.1, not executed here). Runs day 1 of each month at 10:00 local time (the PC must be on Perth time; the installer warns otherwise), as the current user, not elevated, run-when-missed, one instance, 30 minute limit. `monthly-drill-wrapper.ps1` runs `agentvault run -- node real-drill.mjs --config ... --apply --post ... --out <receipts>\real-drill-<time>-<guid>.json` and exits with its code (0 ok, 1 restore failed, 3 post failed, 127 tool missing). `-Install` refuses if the task already exists; use `-Undo` first. The scripts hold no secrets.

### Sandbox kit (`sandbox-drill/`)

A Windows Sandbox config plus script for a clean-machine drill with typed-in keys. See `sandbox-drill/README.md`. Its download fingerprints for MinGit and age are `FILL-ME` until pinned, and the script refuses to run until they are.
