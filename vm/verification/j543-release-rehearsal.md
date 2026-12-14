# J543 offline release rehearsal

Run from the repository root with Git and Node 26 (no packages or service credentials):

```sh
env -u NODE_OPTIONS node --test j543-release-rehearsal.test.mjs
```

The test reads two pinned commits from the local Git object store: release `48c11e69507e89e1379997198c68401c650a2a0d` and historical rollback fixture `2409021f56300b645232fa8967fa0dd8a9b9a23b`. Both commits and their required blobs must already be present. The prior fixture is not evidence of what was installed on either host.

Each case creates its own `.j543-rehearsal-*` directory inside the checkout and removes only that new directory on completion. `staged/`, `installed/`, `backup/` and `restore-*/` use the same detached layout:

- `windows/adapters/paperclip-completion-evidence.mjs` beside `paperclip-run-helper.mjs`
- `linux/services/paperclip-completion-evidence.mjs` beside `paperclip-sweeper.mjs` and its local dependencies

The test checks every bundle file against SHA-256 values calculated from the pinned blobs, including both parser copies. It verifies the prior backup and smoke-tests the staged imports in a fresh Node process (network and write permission not granted). It promotes both parser copies before either consumer and rechecks the installed bundle before considering the install successful. Rollback first verifies the backup, restores from a separate verified copy, and rechecks the hashes and imports; it leaves the backup intact.

The failure case moves the second staged parser out of the way after preflight and after the first parser has been promoted. The actual second rename fails with `ENOENT`. The test observes the mixed parser pair with neither consumer changed, then proves automatic restoration of the entire prior bundle. Separate cases refuse a mismatched pair, a matching pair with the wrong digest, and a corrupted rollback backup.

This is a fixture test, not a deployment command. It models sequential local renames with no active consumers; it does not prove cross-host atomicity, crash or power-loss recovery, Windows rename behavior, restarts, or live checkout provenance. A real rollout needs a separate approved procedure that prevents either consumer from running against the partial set.
