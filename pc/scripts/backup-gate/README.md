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
