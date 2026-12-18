# J543 offline release rehearsal

Run from the repository root with Git and Node 26 (no packages or service credentials):

```sh
env -u NODE_OPTIONS node --test j543-release-rehearsal.test.mjs
```

The test reads three pinned commits from the local Git object store: release `48c11e69507e89e1379997198c68401c650a2a0d`, historical matched-parser baseline `2409021f56300b645232fa8967fa0dd8a9b9a23b`, and historical pre-parser baseline `fa52c7e136075ace9af4c4b41c93c6ddf9dfd26c`. All required Git objects must already be present. Neither baseline is evidence of what was installed on either host.

Each case creates its own private `.j543-rehearsal-*` directory inside the checkout and removes only that new directory on completion. `staged/`, `installed/`, `backup/` and `restore-*/` use the same detached layout:

- `windows/adapters/paperclip-completion-evidence.mjs` beside `paperclip-run-helper.mjs`
- `linux/services/paperclip-completion-evidence.mjs` beside `paperclip-sweeper.mjs` and its local dependencies

The test checks the six managed paths against SHA-256 values calculated from the pinned blobs or an explicit expected absence at the two parser paths. It verifies the prior backup and smoke-tests the staged imports in a fresh Node process (network and write permission not granted). It promotes both parser copies before either consumer and rechecks the installed bundle before considering the install successful. Rollback first verifies the backup, restores from a separate verified copy, and rechecks hashes, expected absences and imports; it leaves the backup intact. Rollback to the pre-parser baseline removes only the parser files at the two managed paths inside the fixture and restores the four baseline files. The historical smoke test checks that both consumers load and reject a result without proof, not that their decision rules match the release.

Two cases make actual renames fail with `ENOENT` by moving a staged source after preflight. One observes one new parser with neither consumer changed, then proves automatic restoration of the matched-parser baseline. The other observes both new parsers and the new first consumer with the second consumer unchanged, then proves automatic restoration of the pre-parser baseline. A separate successful rollout verifies manual rollback to that same baseline. Both pre-parser cases verify that three unrelated files keep their contents, inode and mode: one beside each parser path and one at the fixture installation root. Separate cases refuse a mismatched pair, a matching pair with the wrong digest, and a corrupted rollback backup.

This is a fixture test, not a deployment command. It models sequential local renames with no active consumers; it does not prove cross-host atomicity, crash or power-loss recovery, Windows rename behavior, restarts, or live checkout provenance. A real rollout needs a separate approved procedure that prevents either consumer from running against the partial set.
