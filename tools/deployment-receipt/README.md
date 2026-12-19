# Offline deployment receipt

Use this check to compare explicitly reviewed source files at a full Git commit ID with a detached staging copy. Run it with Python 3.11 or newer and Git from the root of a trusted local checkout on Linux or another POSIX system. Use a dedicated, untracked directory inside that checkout for the stage. Review each source and its destination before running the check. Use only source code and service definitions with no credentials, patient data or private host values.

For example, if the reviewed timer is staged at `rehearsal/vm/paperclip-wa-health-trim.timer`, run:

`python3 tools/deployment-receipt/verify.py "$REVIEWED_COMMIT" rehearsal vm/services/paperclip-wa-health-trim.timer=vm/paperclip-wa-health-trim.timer`

Pass one `SOURCE=STAGED` mapping per reviewed file. The tool checks actual Git blobs at the pinned commit. At the reviewed baseline, the repository README lists `pc/adapters/run-hermes-cloud.mjs` as excluded even though Git tracks it. The separately excluded `pc/scripts/patch-common.mjs` is absent from that commit.

The JSON receipt records the commit and expected SHA-256 for each selected path. Exit `0` means every staged file matches exactly, including line endings. Exit `1` reports changed, missing or unsafe files. Exit `2` refuses invalid inputs and emits no receipt. The tool skips unlisted files, rejects links and special files, and refuses obvious sensitive paths and source markers. The checks for sensitive content are partial, so manual review governs which files may be selected.

The receipt verifies the selected bytes in a local copy at the time of the check. It provides no evidence about service state, installed files, file modes or the completeness of a release. The verifier reads local Git objects and staged files and writes its report to stdout.

Run the synthetic checks with `python3 tools/deployment-receipt/test_verify.py`.
