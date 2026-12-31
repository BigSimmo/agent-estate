# File-tidy tools (B13 mail tidy, B16 sync check)

_Last updated: 2026-12-23 by Claude. Last checked: 2027-01-01 by Claude._

Read-only helpers. None of them deletes, moves or uploads anything. Lists of file names only go to a
private local file (`--names-out`, `--out`, mode 600), because work-attachment names can be private.
stdout carries counts only.

| Tool | Plan item | What it does |
| --- | --- | --- |
| `attachment-inventory.mjs <root>` | B13 K2 (F216, I91) | Files and bytes per lane folder, from metadata only. Never opens a file. |
| `copy-verify.mjs` | B13 K3, B16 L2 (F181) | Compares a local folder (md5 computed locally) with a cloud listing. A copy counts only when size **and** md5 match. `--bidirectional` also counts cloud-only files (weekly two-way check). Exit 0 = no gaps, 1 = gaps. |
| `sync-check.mjs` | B16 L2 (F181) | Weekly two-way check. Loops over `{name, pc, cloud}` pairs from a local config (outside git), runs the same size + md5 compare in both directions, and writes one counts-only JSON report per run. Never touches compared files. Exit 0 in sync, 1 differences, 2 bad config, 3 error. |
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

## Encrypted copies: `attachment-encrypt.mjs`

Writes an [age](https://github.com/FiloSottile/age) encrypted copy of every file under a folder, checks each copy by decrypting it and
comparing SHA-256, and resumes after an interruption. It never deletes, moves or changes a source file and has no delete mode. It
creates no keys: pass existing public keys with `--recipient`, and the matching private key on stdin (never as an argument).
Copies have opaque names; original names sit only inside encrypted records. `count` reads metadata only; `encrypt` is a dry run
without `--apply`.

    node attachment-encrypt.mjs count <root> --beside
    <private key source> | node attachment-encrypt.mjs encrypt <root> --beside --recipient age1... --identity-stdin [--apply]
    <private key source> | node attachment-encrypt.mjs verify  <root> --beside --identity-stdin
    <private key source> | node attachment-encrypt.mjs restore --out <encrypted folder> --to <empty folder> --identity-stdin

Exit codes: 0 ok, 1 files need attention, 2 refused, 3 error, 4 not enough disk space.
Tests (needs `age` and `age-keygen`): `node --test pc/scripts/file-tidy/test-attachment-encrypt.mjs`.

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

## Weekly two-way sync check (F181): `sync-check.mjs`

Compares each PC folder with its cloud copy (a synced cloud folder, or a JSON listing as above) by path, size and md5, in both directions: files only on the PC, files only in the cloud, and changed files all count as differences. It is read-only. stdout and the report hold counts and the pair labels you chose; no file names or paths.

- Config (never committed): `%LOCALAPPDATA%\file-tidy\sync-check.json` on Windows, `~/.config/file-tidy/sync-check.json` elsewhere, or `--config <file>`. Shape: `{"pairs":[{"name","pc","cloud"}]}`. Copy `sync-check.example.json` (placeholder paths only) and edit it.
- Reports: `reports/` beside the config (or `--reports-dir`), one file per run, mode 600.
- Run by hand: `node sync-check.mjs`. An empty side or an unreadable folder is an error (exit 3), never a pass.
- Schedule: `install-weekly-sync-check.ps1` registers task "File-tidy weekly sync check", Sundays 05:13 local. `-WhatIf` only prints. Undo: `install-weekly-sync-check.ps1 -Uninstall`. Not installed yet: the registry record `pc-file-tidy-weekly-sync-check` is paused until that PC step is done.
- Tests: `node --test pc/scripts/file-tidy/test-sync-check.mjs` (temp folders, made-up files).
