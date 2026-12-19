# Backup gate

Proves each backup **format** can be restored and opened. Uses only made-up data and throwaway keys created in a
temp folder; never reads real backups, keys, secrets or the network.

```
node pc/scripts/backup-gate/run.mjs [--only a,b] [--out tile.json] [--strict] [--timeout-ms 120000]
node --test pc/scripts/backup-gate/test-run.mjs pc/scripts/backup-gate/lib/test-*.mjs pc/scripts/backup-gate/kinds/test-*.mjs
```

Prints one JSON line `{checkedAt, ok, passed, failed, skipped, kinds}`; exit 0 if `ok`. `--strict` counts skipped as failure.
`--out` writes the same JSON for a dashboard tile.

## Kind interface (`kinds/<name>.mjs`, files starting `test-` are ignored)

```js
export async function check({ tmpDir })  // -> { kind, ok, files, msElapsed, skipped?, reason? }
```

- `tmpDir` is fresh per kind and always removed by the runner.
- Tool missing => `{ ok: true, skipped: true, reason }`, never a throw (a throw becomes `ok:false`).
- Never touch real data. Running a kind file directly prints its JSON.

## Kinds

- `ocenc` — Hermes/OpenClaw Cloud (OCBK1 -> gzip -> AES-256-GCM -> RSA-OAEP wrap -> OCENC1 -> base64 armor). Runs the
  real `openclaw-backup.mjs` (found via `OCENC_PRODUCER`, else default checkout paths) with a throwaway RSA key and
  restores with `lib/ocenc-decrypt.mjs`; also checks that a tampered byte is rejected.
- `git-bundle` (reports as `wardflow-bundle`) — `git bundle create/verify`, clone, compare heads and file hashes.
