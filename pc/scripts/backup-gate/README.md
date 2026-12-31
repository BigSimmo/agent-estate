# Backup gate

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude._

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
  real `openclaw-backup.mjs` (found via `OCENC_PRODUCER`, else `~/agent-backups/tools/openclaw-backup.mjs`, `/home/user/agent-backups/tools/openclaw-backup.mjs`, or legacy `openclaw-backups-enc/tools/openclaw-backup.mjs`) with a throwaway RSA key and
  restores with `lib/ocenc-decrypt.mjs`; also checks that a tampered byte is rejected.
- `git-bundle` (reports as `wardflow-bundle`) — `git bundle create/verify`, clone, compare heads and file hashes.
- `paperclip-age` (reports as `paperclip`) — synthetic `.tar.gz` -> age backup: header, decrypt with both recipient keys, file hashes, tamper and wrong-key rejection.
- `browsernode` — synthetic BrowserNode `.ocbackup`: restore, hash and SQLite checks, tamper and wrong-key rejection.
- `edgehub` — synthetic Edge Hub configuration backup made from fixture files.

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

**Timeouts:** `--timeout-ms` (default 600000 = 10 minutes) is the limit for each kind; the child processes (`git`, `age`, `tar`) inside it share it, so a slow restore ends inside that time and cleans up as usual. There is no separate 60 s cap (a `git fsck` on a 126 MB Ward Flow bundle took 62 s). Every child still has a timeout.

### Posting the result: `--post`

`real-drill.mjs --apply --post https://edge.joshsimpson.me/api/backup-gate [--out FILE]` sends a counts-only result to the hub (Bearer token from env `EDGE_HUB_TOKEN`, supplied by `agentvault run`). `--post` is refused without `--apply` (a dry run restores nothing). The JSON is printed and `--out` written first; exit 3 if the post fails. Kinds are renamed `real-paperclip`, `real-ocenc` (or `real-hermes`, `real-openclaw`, `real-ocenc-<folder>`: lowercase letters, digits and hyphens only, max 40 characters, as the hub requires), `real-browsernode`, `real-wardflow-bundle`; backup names, ages and sizes are never sent.
**Separate key:** the hub stores real restore drills (`source: "real-drill"` or all kinds starting with `real-`) under `backup-gate:real-latest`, separate from the synthetic gate result (`backup-gate:latest`).

### Monthly real drill (`drill-via-agentvault.mjs`, `install-monthly-drill.ps1`)

```
node pc/scripts/backup-gate/drill-via-agentvault.mjs --config FILE --out RECEIPT [--only hermes,wardflow] [--post https://URL]
powershell -File pc\scripts\backup-gate\install-monthly-drill.ps1                    # same as -WhatIf: prints what it would register
powershell -File pc\scripts\backup-gate\install-monthly-drill.ps1 -Install           # registers "Estate monthly real restore drill"
powershell -File pc\scripts\backup-gate\install-monthly-drill.ps1 -Undo              # removes only that task
```

**What one run does**, kind by kind: copies the single newest backup into `<workRoot>\monthly-<time>\offpc\<kind>`, checks its `.sha256` if one is published, restores it with `real-drill.mjs`, then deletes the copies.
- **Newest** means the newest timestamp in the file name. Modified times are ignored because copying resets them.
- **Sources** are only listed by name and read, never written to, moved or deleted. `r2` downloads from the bucket with the `aws` CLI. `folder` holds the backups directly. `dated-folders` looks in the 6 latest `YYYY-MM-DD` folders. Nothing is searched recursively.
- **Keys** are injected by agentvault into one child process per kind, and Ward Flow needs none. If the local agentvault hub is healthy it is used, otherwise the launcher is started over stdio. The route is chosen once: after a command is sent, a timeout or error is a failure and is never retried, so a slow drill cannot run twice.
- **Limits:** each vault call is capped at 600 seconds by agentvault, so each restore gets 540 seconds and can wipe its own temp folder first.
- **Clean-up** deletes only files this run created, then folders that are empty. Anything else (for example a clone left by a killed child) is kept, and the receipt says `cleanupComplete: false` with its location. Restored data may be in there, so check it by hand.

**Config** is a JSON file on the PC, never in this repo, because it names vault items. Copy `monthly-drill.example.json` to `%USERPROFILE%\.estate-drill\monthly-drill.json`. Set `offPc` to `false` for a backup that only exists on the PC; it is copied into the receipt.

**BrowserNode recovery from R2.** Keep the local source until a separate, approved encrypted copy exists. Confirm the independent passphrase is recoverable, and check the remote object and its published checksum. For an isolated restore use a private config with only `sources.browsernode` set to `{"type":"r2","bucket":"example-bucket","prefix":"browsernode/","offPc":true}`, read-only R2 credentials and a separate `DRILL_BROWSERNODE_PASSPHRASE` reference. This runner never creates a remote backup. Verify the receipt names BrowserNode and shows a current backup, R2 source, checksum match, restored files and complete cleanup. The offPc field alone is a configuration assertion.

**Failure alerts are on.** A nonzero drill exit routes one generic RED note via the installed notifier (`%LOCALAPPDATA%\hermes\pc-control\notify-josh.ps1`). This may relay externally under normal alert policy. Pass `-NoAlert` to the installer or wrapper to turn it off. `-AlertOnFailure` is still accepted and changes nothing. The original exit code survives notification failure. An installed task picks this up once the PC checkout it runs from is on this version; nothing needs reinstalling. This does not detect a task that never launches or is terminated by the scheduler. Check for missing receipts separately.

**Receipt:** `{checkedAt, ok, passed, failed, skipped, cleanupComplete, kinds:[{kind, ok, files, offPc, source, backup, sha256, msElapsed, reason?}]}`. `sha256` is `match`, or `none` when no checksum is published. `files` is 1 for a Hermes or OpenClaw backup in the W5 format, which holds one archive. Exit codes: 0 ok, 1 a kind failed or clean-up is incomplete, 2 bad arguments or config, 3 post failed, 127 script or node missing.

**Posting to the hub is off by default.** `-Post` (and optionally `-HubUrl`) on the installer or wrapper turns it on; it needs `keys.EDGE_HUB_TOKEN` in the config and sends counts only.

**Installer options:** `-ConfigPath`, `-ReceiptDir` (default `%USERPROFILE%\.estate-drill\receipts`), `-RepoPath` (default: three folders above the script), `-Post`, `-HubUrl`, `-NoAlert`. The task runs on day 1 of each month at 10:00 local time (the PC must be on Perth time; the installer warns otherwise), as the current user, not elevated, run-when-missed, one instance, 2 hour limit. `-Install` refuses if the task already exists; use `-Undo` first. The scripts hold no secrets.

Tests (synthetic only): `node --test pc/scripts/backup-gate/test-drill-via-agentvault.mjs pc/scripts/backup-gate/lib/test-drill-fetch.mjs pc/scripts/backup-gate/lib/test-vault-run.mjs`

### Sandbox kit (`sandbox-drill/`)

A Windows Sandbox config plus script for a clean-machine drill with typed-in keys. See `sandbox-drill/README.md`. Its download fingerprints for Node, MinGit, and age are pinned in `sandbox-drill.ps1` (the script refuses to download if any is reset to `FILL-ME` or fails SHA-256 verification). `*.enc` files are split by `hermes`/`openclaw` subfolder or filename prefix so both restore separately.
