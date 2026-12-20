# File-tidy tools (B13 mail tidy, B16 sync check)

Read-only helpers. None of them deletes, moves or uploads anything. Lists of file names only go to a
private local file (`--names-out`, `--out`, mode 600), because work-attachment names can be private.
stdout carries counts only.

| Tool | Plan item | What it does |
| --- | --- | --- |
| `attachment-inventory.mjs <root>` | B13 K2 (F216, I91) | Files and bytes per lane folder, from metadata only. Never opens a file. |
| `copy-verify.mjs` | B13 K3, B16 L2 (F181) | Compares a local folder (md5 computed locally) with a cloud listing. A copy counts only when size **and** md5 match. `--bidirectional` also counts cloud-only files (weekly two-way check). Exit 0 = no gaps, 1 = gaps. |
| `retention-list.mjs` | B13 K5 (F221) | Lists local files older than N months (default 12) that already have a verified cloud copy and are unchanged since (re-checked against `--local-dir`). List only. |

The cloud listing is a JSON array of `{path or name, size, md5 or md5Checksum}`, for example a Google Drive
`files.list` export with `fields=files(name,size,md5Checksum)` flattened to relative paths.

Typical PC run (B13 K4, in the wave's single PC run):
1. `node attachment-inventory.mjs <attachments root>` (before counts).
2. Copy files with no Drive copy into the work-documents Drive folder (copy only, existing route).
3. `node copy-verify.mjs --local-dir <root> --remote-json <drive listing> --names-out <private file>` until `gaps` is 0.
4. Optional: `node retention-list.mjs --verify-json <private file> --local-dir <root> --out <private file>`. Removing anything
   afterwards needs the owner's typed words naming it, and is not done by these tools.

Tests: `node --test pc/scripts/file-tidy/test-file-tidy.mjs` (made-up files only).

Exit codes: 0 ok / no gaps, 1 gaps, 2 usage or empty input, 3 error (only an error code is printed, never a path). Duplicate paths (Drive allows them, and case-only differences) are reported as `ambiguous-path` gaps.
The retention list is a snapshot: re-run `copy-verify.mjs` (md5) on the listed files immediately before anyone acts on it.

## Safe file actions with undo (F173): `safe-file-action.mjs`

The one helper that may move, rename or sort files. It never deletes and never overwrites. Default is a dry run.

- Plan file: `{"actions":[{"op":"move","from":"...","to":"..."},{"op":"rename","from":"...","to":"new-name.pdf"},{"op":"sort","from":"...","folder":"..."}]}`.
- Config: `{"allowRoots":["C:\\Users\\<you>\\Downloads"],"protectedRoots":[],"maxActions":50}`. Anything outside `allowRoots` is refused. Built-in protected roots (clinical library, `G:\My Drive\RAG`, Windows and Program Files folders) are always refused, even if allowed.
- The whole plan is checked first. One bad line refuses everything. More than 50 actions is refused.
- With `--apply` each step writes an `intent` line (from, to, SHA-256) to the journal **before** moving, then a `done` line after the hash is re-checked. Same-volume moves only. The first problem stops the run; earlier steps stay undoable.

Install: nothing to install. Copy the folder to the PC when wanted.
Dry run: `node safe-file-action.mjs plan.json --config cfg.json`
Apply: `node safe-file-action.mjs plan.json --config cfg.json --apply --journal <file.jsonl>`
Undo: `node safe-file-action.mjs undo <file.jsonl> --config <cfg>` (preview) then `... undo <file.jsonl> --config <cfg> --apply`. The allow-list and protected-root checks always run on undo, using the config you pass with `--config` (required: the journal header never chooses it; undo also refuses if the config changed since the journal was written). Reverses in order; refuses if the file changed or the old path is now taken.
Tests: `node --test pc/scripts/file-tidy/test-safe-file-action.mjs`.
