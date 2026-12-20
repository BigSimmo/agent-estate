# Save this (plan item B16 L3) and auto-file (F151)

Files a note or document into the right Drive lane with a dated name and tags. Plain Node, no installs, made-up
data in the tests. **Default is a dry run: it prints the plan and writes nothing.**

## Lanes and folders

Same four lanes as the `remember` skill and the Drive map: `personal`, `work`, `projects`, `system`.
The lane picks a sub-folder: personal and work use `Inbox`, system uses `Agent-Ops`, projects use the project folder
(`PsychSift`, `Ward-Flow-Synthetic`, `Caring-Contacts`) or `General`. If nothing fits the item goes to personal `Inbox` with
reason `unclear` (auto-file leaves unclear files where they are). The lane's **root** folder comes from your config.

Names are `YYYY-MM-DD short title.ext` (Perth date, 60 characters of title, characters Windows and Drive reject removed).
Tags are lowercase, de-duplicated, at most 8, and always start with the lane.

## Hard refusals

- **Work stays work.** Anything marked work (`--lane work` (whitespace and case ignored), kind `work-mail` or `work-attachment`, or a marker such
  as "WA Health", "WA-Health", "WA_Health", `wahealth`, `health.wa.gov.au` or `DoHWA` anywhere in the title, source, tags,
  text or file name) can only be saved to the work lane. Asking for another lane is refused (exit 1). Work results carry
  `noIndex: true` (front matter `no_index: true`, or `"noIndex": true` in the sidecar): never send them to search, library or
  memory (plan items F228, F150).
- **Possible patient detail.** If the title, text, tags, source or file name contains MRN, UMRN, DOB (also as `DOB_list`, `mrn_123`), "date of birth",
  "patient:" or "patient_notes"/"patient name/record/id/details", nothing is saved
  and no lane is chosen (exit 1). The refusal message never repeats the text.
- **File contents are checked too (`--file`).** Plain text files (`.txt .md .markdown .csv .tsv .json .yaml .yml .log`, up to 5 MB, strictly valid UTF-8, or UTF-16 with a byte-order mark; malformed text is refused) are read and checked for the same markers as if the text had been typed (also with markdown emphasis and inline tags removed, so
  `M**R**N` is caught); a hit is refused. Formats whose visible text differs from their source (rtf, html, xml, office) are refused.
  The tags sidecar is written before the file, and removed again if the file cannot be created, so no untagged copy is left.
  A larger text file is refused ("too large to check"). Any other type (pdf, docx, images, or text that cannot be read, e.g. NUL bytes without a byte-order mark) cannot be
  checked, so it is refused in every lane, work included, with "contents cannot be checked for patient detail; save it
  by hand". There is no bypass flag. Contents are never printed.
  `auto-file.mjs` checks text-type files the same way and skips everything else (other types, unreadable or too-large
  text); nothing is ever filed by name alone. save-this writes the exact bytes it checked (never a fresh copy of the
  path), and auto-file records each file's sha256 in the plan, refuses a changed hash at apply, and publishes each file
  from the screened snapshot (never by renaming the live source).

## Config (outside git)

JSON map of lane to folder root. Location: `SAVE_THIS_CONFIG`, else `%LOCALAPPDATA%\save-this\lanes.json` on Windows,
else `~/.config/save-this/lanes.json`. Copy `lanes.example.json` and edit the paths. Missing config with `--apply` exits 2.

## save-this.mjs

```
node save-this.mjs --title "Banana bread recipe" --text "..." [--lane x] [--tags a,b] [--kind k] [--source s] [--json]
node save-this.mjs --title "Trip notes" --file <path-to-text-file> --apply
```

`--apply` only **creates**: it copies the file, or writes a `.md` note. If the target exists it adds ` (2)`, ` (3)`...
Nothing is deleted, moved or overwritten. Tags go in the note's front matter (`.md`) or a sidecar `<name>.tags.json`
(`{"tags":[...],"lane":"...","noIndex":false}`) for other files. Exit codes: 0 ok, 1 refused, 2 usage or config.

## auto-file.mjs (F151)

```
node auto-file.mjs --inbox <folder> --out plan.json            # step 1: write a plan, move nothing
node auto-file.mjs --apply --plan plan.json --inbox <folder>   # step 2: move, with an undo log
```

The plan (mode 600, it holds file names) lists from, to, lane, name, tags, reason, size and mtime for the top level of the
folder only. Work files go only to the work lane. Patient-marker files are skipped, unclear files are left in place. Only readable
text files are filed: PDF, Office, images and unreadable or too-large text are skipped ("file it by hand"), never
decided by name.
Apply takes a stored plan and the **same `--inbox` again** (it must equal the plan's inbox, and the inbox must not be
inside or equal to any lane root). It re-checks every source (sits directly in the inbox, is a regular file not a symlink
or folder, same size and mtime), refuses existing targets, re-decides each lane from the file name, and requires `to` to
match the recomputed target apart from a ` (n)` suffix, so an edited plan cannot move a work file elsewhere. One bad entry refuses the
whole plan, and at most 50 files go per apply. Each file is then **published from the exact screened bytes** with
exclusive create (never an overwrite), its sidecar is written, and the source is **never deleted**: it is renamed into
a fresh `<inbox>/.filed/<apply>/` folder (plan ignores dot folders), so a newer revision saved meanwhile is kept too.
That folder is reserved before anything is published and must be a real folder inside the real inbox (a link or junction
is refused, `archive-unavailable`).
Apply writes the sidecar before the copy (a failed copy removes the sidecar again). A file whose source could not be
archived is reported as `partial` (exit 1). Every step is logged to a journal **reserved with exclusive create** (default `plan.json.undo.jsonl`; an existing one
is refused, so two applies never share a journal).

**Content check:** for text-like files in the inbox (same extension list and 5 MB limit as above) the plan reads the content
and skips the file with reason `possible patient detail` on a marker (or `too large to check for patient detail`). Other
file types are skipped. Apply re-reads and re-checks the content the same way before any move
(`patient-detail-on-recheck`) and refuses a changed sha256 (`source-content-changed`).

**Sidecars:** after each file is published, apply writes `<moved name>.tags.json` (`{"tags":[...],"lane":"...","noIndex":true|false}`,
so WA Health files carry `noIndex: true`) next to every moved file. It is create-only: if one already exists apply refuses
the whole plan before moving anything (`sidecar-exists`), and plan avoids names whose sidecar exists. The sidecar path
and its hash are recorded in the journal.

**Undo** (a dry run unless `--apply` is given):
`node auto-file.mjs --undo plan.json.undo.jsonl --inbox <same inbox> --config <lanes.json> --apply` (`--config` is required)
Newest first, it touches only artifacts that apply created: same path **and** the inode journalled at creation (anything
else is kept). Finished entries are journalled as `undone`, so replaying a journal never touches a later filing.
It checks each published copy is inside a lane root and still matches its recorded sha256 (else `target-changed`, left
alone), restores the archived source with a no-clobber link (or writes the copy there with exclusive create; an
occupied path keeps both the new file and the archive). The lane copy is removed only if its exact revision is still
recoverable on the inbox side (restored file or archive with the same digest); otherwise it is kept as the only copy of
the screened revision. The sidecar is removed only if unchanged and its copy was removed.
Each artifact is handled on its own, so a copy removed before undo does not block restoring the source or the sidecar.

## Cloud agents with only a Drive connector

They cannot run these scripts on the PC. Run `save-this.mjs --json` (a dry run, so no config is needed) on any machine or
work out the same fields by hand: `lane`, `folder`, `name`, `tags`, `noIndex`. Then create the file with the Drive connector
in that lane's folder, using that name, and put the tags in the note's front matter or a `.tags.json` file beside it.
Same rules by hand: never put work in a non-work lane, never save anything with possible patient detail, never overwrite
(add ` (2)`), never delete.

Tests: `node --test pc/scripts/save-this/test-save-this.mjs`
