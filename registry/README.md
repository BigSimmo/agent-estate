# Estate registry

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude._

This is the GitHub inventory for the central hub (JOSA-930). Each JSON file in a category describes one item. The relative path is its stable identity. Add or update the item through a pull request. Keep runtime health, run history, account addresses, credentials and any mail or patient content out of these records.

Run from the repository root with Python 3.10 or later. For fingerprints, point at a clean checkout of the exact published ai-rules revision.

### Paperclip expiry nudges

The weekly registry report remains a simulation. For live operations, use one
private SQLite journal shared by all invocations on the same operator host.
Set `PAPERCLIP_COMPANY_ID` and supply `PAPERCLIP_API_KEY` in the environment.
Use a Paperclip agent credential with permission to create issues and assign the
selected agent, or an authorized board credential. The guard proxy's
`paperclip-automation` credential has read access here and refuses issue creation.
Keep the journal outside the checkout and back it up with the operator's private state.

Use today's Perth date for `DATE` and an absolute private path for `JOURNAL`.
Preview the exact key before applying. For a write, enable
`PAPERCLIP_REGISTRY_NUDGE_LIVE=1` in the operator's environment.

```sh
python -B registry/nudge.py --as-of DATE --journal JOURNAL
python -B registry/nudge.py --as-of DATE --journal JOURNAL --apply KEY
python -B registry/nudge.py --as-of DATE --journal JOURNAL --apply KEY --to AGENT
python -B registry/nudge.py --as-of DATE --journal JOURNAL --undo KEY
python -B registry/nudge.py --as-of DATE --journal JOURNAL --reconcile KEY
```

- Apply creates one low-priority backlog task assigned to the registered owner.
  This puts the nudge on their Paperclip board without starting a worker.
- A confirmed nudge becomes eligible for reassignment after seven days. `--to`
  selects a different registry agent in the same company. `--undo` restores the
  previous agent of a confirmed reassignment if its native receipt and resulting
  revision still match. Both operations require the [Paperclip overlay](../vm/proposals/f80-nudge/README.md)
  and a native creation receipt. Older servers can still create backlog nudges.
  Those nudges are ineligible for assignment through this command. The issue stays in backlog and
  the operation leaves execution and wake requests untouched.
- The journal records intent before writing, the returned issue ID before
  confirmation, and the time of verification. A definite refusal is retained in
  the audit history and the same key can be retried. An uncertain result appears
  under `pending` and blocks further writes for that key. Use `--reconcile KEY`
  to verify a recorded create response or to fetch an assignment receipt. A known
  commit closes even if the issue has since changed or current readback is unavailable.
  The journal reports `currentState` and disables assignment or inverse undo from
  an overwritten or unverified revision. If a create response was lost or matched a
  different issue by title, inspect the task and activity
  with the board operator. Keep using the original journal, including after a
  refusal or lost response. Paperclip retains create idempotency keys for seven
  days, and the journal is the long-term record.

| Command | Output |
| --- | --- |
| `python registry/build.py dashboard` | Inventory for the authenticated Hub. Each category has item IDs and names; active system-map categories (`agents`, `servers`, `connections`, `browser-routes`) also emit `place` and `monitoring`. Mailbox visibility is enforced here. |
| `python registry/build.py paperclip` | Paperclip inventory with provenance and existing Paperclip IDs where available. |
| `python registry/build.py fingerprints --rules-root ../ai-rules` | Canonical rule check-in payload for the Hub: `agent=ai-rules`, `kind=source`, and SHA-256 hashes of the files listed in `rules.json`. Hash UTF-8 file bytes with CRLF converted to LF on all hosts. |
| `python registry/build.py automation-register` | Existing Paperclip checker format. Only records with a `checker` object enter this view. The checker still reads run evidence from JOSA-770. |
| `python registry/build.py status [--as-of YYYY-MM-DD]` | Compact status for the Hub dashboard (JOSA-1043): `generatedAt`, `counts` (total, expiring30, expiring14, expired, retired, stale, renewOverdue, renewDue14, renewDue30) and `items` with owner, expectedVersion, expiresOn, checkedOn and stale. `renewOverdue`/`renewDue14`/`renewDue30` count `renewOn` dates on `connections` and `credentials` (aggregate counts only; credentials are never listed). The date defaults to today in Perth (+08:00). The committed copy is `registry/views/status.json`; regenerate it with `--as-of <date> --output registry/views/status.json` (a test fails if it is out of date or over 20 KB). |
| `python registry/build.py incidents` | Incident register (JOSA-1073): one line per incident with `id`, `owner`, `status`, `openedOn`, `closedOn`, sorted by `openedOn`. |
| `python registry/build.py data-map` | Where each kind of information lives (JOSA-1077): records grouped by `privacyClass`, each with `id`, `name`, `location`, `infoKind`, `owner`. |
| `python registry/build.py connection-tests` | Connection test coverage (JOSA-1098): one row per connection, sorted by ID, with `id`, `owner`, `version`, `testCall` and `missing` (which of `version` and `testCall` are not recorded). |
| `python registry/build.py manual [--output registry/views/manual.md]` | Generated start-here manual (JOSA-1111) in Markdown: a short intro and one section per category with a table of name, owner and checked-on date (or "not checked"). Credentials and renewals appear as counts only. It lists no sources or URLs and is deterministic. The committed copy is `registry/views/manual.md`; regenerate it after any registry change (a test fails if it is out of date). |

Each record needs a `name` and a `source`, and may carry `checkedOn` (YYYY-MM-DD, last verification). Without `checkedOn`, or when it is over 30 days before the as-of date, the item counts as stale. Agent and project records can link to a Paperclip object via `paperclipId`. Mailboxes need an explicit `dashboard` boolean. Automation records may carry a host and the cadence reported by their source. The nested `checker` payload preserves the existing automation register job, including its ID, aliases, status, evidence and maximum gap. Adding an inventory record alone never enables a stale alert.

## Connection, credential and browser inventory

- Connections carry an owner, sign-in method and expiry field. The audited
  manifest supplies installed client assignments and authentication methods
  when identifiable. Unknown metadata stays explicit.
- Connections may also carry an optional `testCall` (the name of the tool to call as a test) and `version`, both non-empty strings. Never invent values: leave them out until verified. Any other new key on a connection record fails to load.
- Credential records contain a pseudonymous vault inventory ID and coarse
  service label. They exclude vault references, usernames, URLs and secret
  values. The 1Password metadata route does not report expiry dates.
  `python registry/build.py credential-expiries --as-of YYYY-MM-DD` emits
  due and overdue items for the Paperclip sweeper, with one stable key per
  credential and expiry date. The scheduler has yet to consume this output.
- For JOSA-951, use `expectedVersion` on an agent record for its independently verified
  desired version. Cards, subscriptions and other renewals belong in optional
  `registry/renewals/` JSON records with `name`, `source`, `owner`, `kind` and `expiresOn`.
  Card filenames, display names and owner labels must contain no digits. Keep all card
  identifiers and secrets out of records. `python registry/build.py hub-checks` emits
  the expiry date and stable ID, or the agent ID and expected version, for the Hub.
- The ordered browser ladder is tool door, page fetch, cloud browser, PC
  agent browser and screen control. Each entry declares daily test
  cadence. Check-in evidence and scheduling remain with the runtime owner.
- Copilot CLI is archived under `retired-agents/` and does not appear in
  active views. Gemini CLI remains listed in `agents/` as an on-demand PC
  agent (`place: "PC"`, `monitoring: "on-demand"`), matching
  `working-rules.md` and `core-facts.md`. The retired browser-connect
  `colab-mcp` connection (superseded by `colab-headless`) is archived under
  `retired-connections/`. Grok Bot stays listed as paused with its documented
  recovery path under JOSA-932. Antigravity stays active.
- Active `agents`, `servers`, `connections` and `browser-routes` records carry
  `place` (`PC`, `VM` or `Cloud`) and `monitoring` (`live`, `paused`,
  `on-demand`, `passive`, `paid-unprobed` or `sensitive`) so the Hub System
  Map places every item and never fakes live status for passive, paused,
  paid or sensitive services.

## Least access (F129)

Each agent should hold only the keys its job needs. To report verified holdings, run locally with an evidence directory outside the repository:

```sh
python registry/build.py least-access --holdings-dir /path/to/private/holdings
```

- Agent records may carry `allowedServices`: a list of distinct lowercase labels (connection IDs or coarse service labels) the agent's job needs. `[]` means it needs no keys; leaving it out means unknown. No digit runs of six or more, `@`, URLs or vault references.
- Credential records may carry a coarse `service` label, in the same style, so a held key can be matched to a service.
- Each `<agent-id>.json` contains `name`, `source`, optional `checkedOn` and `holds`, a list of existing pseudonymous IDs from `registry/credentials/`. Use a current, complete binding inventory for that agent and match bindings to IDs using provisioning or rotation records. A binding name or a registry owner alone cannot establish access. Record `[]` only after confirming an empty inventory. If coverage is incomplete, omit the agent and keep `held` as `unknown`. Keep snapshots, binding names, vault references and values out of Git and shared logs. Omitting the flag retains compatibility with `registry/holdings/`.
- `vaultAttribution` lists credential IDs attributed to the agent in the 19 December 2026 vault metadata audit (JOSA-1157). These records identify who a credential serves and may include shared or historical bindings. They are excluded from the access comparison. An empty list means the audit has no attribution for the agent.
- The comparison lists `allowed`, `held`, `extra` (a held credential whose service is outside `allowedServices`) and `unclassified` (a held credential without a service label). It reports `unknown` if either the allowed set or holdings are unavailable. The default is report-only. `--strict` exits 1 when the comparison finds an extra or unclassified credential.
- The weekly run writes aggregate counts only to `least_access.json` using `--summary-only`. The private report provides the per-agent detail.

## Incidents

`registry/incidents/` holds one JSON record per incident: `name`, `source`, `owner`, `openedOn`, `status` (`open` or `closed`) and, for closed incidents, `closedOn`. A missing owner, other status, or a closed record without `closedOn` fails to load. The folder may be empty or absent. Incidents are a separate register: they are excluded from the `status`, `dashboard` and `paperclip` views. Keep patient detail and credentials out of incident records. Synthetic examples for tests live in `registry/fixtures/incidents/`.

## Data map

`registry/data-map/` records where each kind of information lives, never what it contains. Fields: `name`, `source`, `location`, `infoKind`, `owner` and `privacyClass` (`public`, `internal`, `private`, `work-mail` or `patient`). Loading fails on any other class, and on any string value that has an `@` sign or a run of six or more digits. Write locations as places only: no sample content, people, numbers, subjects or file names. Like incidents, the data map is excluded from the `status`, `dashboard` and `paperclip` views.

## Inventory and existing consumers

- [Adapter manifest](https://github.com/BigSimmo/ai-rules/blob/main/adapter-manifest.json) lists client rule-loading paths and evidence. Use the registry for the estate roster and reference fingerprints. Keep the manifest for adapter installation, reviewed hashes and rollout checks.
- [MCP manifest](https://github.com/BigSimmo/ai-rules/blob/main/mcp/manifest.json) describes per-client routing and boundaries. Use the registry for connection inventory. Keep the manifest for routing, permissions, and validation.
- [Automation register](https://github.com/BigSimmo/agent-estate/blob/review-base/docs/automation-register.md) supplies the current checker runtime format. Generate the production input from this registry before changing the VM checker path. Verify all existing jobs by ID and preserve their schedules, aliases and freshness conditions during the cutover. Keep the preceding operational artifact for one-step recovery.
- [JOSA-770](https://paperclip.joshsimpson.me/JOSA/issues/JOSA-770) contains the Schedule directory evidence. The registry incorporates its dated agent and project inventory and the observed Windows estate tasks. Schedule estimates, missing Windows rows, legacy relay rows and unidentified runtimes still need reconciliation. A recorded item is an inventory claim, with its source, and does not imply a fresh check-in.
- [Edge Hub](https://github.com/BigSimmo/edge-platform/blob/phaseA-estop/HUB.md) keeps observed health in D1. Join inventory and check-ins by stable ID, and show missing evidence distinctly from healthy state. Keep the generated inventory behind the same existing Access policy as the summary.

Paperclip's live project creation and alert deduplication are tracked under JOSA-931. Agent contract checks and timer installation are tracked under JOSA-932. JOSA-926 owns the live Hub deployment.
## Renewal and removal (JOSA-981)

`python -B registry/build.py check-keys` reruns the offline twin rehearsal for
all credentials and, conservatively, every connection (including unknown methods).
These are records, not a count of distinct secrets. `owner` is accountable for
coordinating the work, not authority to grant access. Initial internal renewal
deadlines (`renewOn`) are spread over four weeks starting 21 Dec 2026 in registry
order per category. Move earlier for provider deadlines. Never infer a provider
`expiresOn` from this schedule. Set the next renewal after an actual renewal.

Follow the record's `replacementPath` using its stable category/ID:

- `issuer`: confirm the issuer and consumers privately, request a second scoped
  credential via the approved issuer flow, and stage it in the agent vault.
- `login`: have the owner establish a separate replacement session via the
  supported login flow. Keep the working session until verification.
- `consent`: Josh authorises a parallel grant for the same client and scopes.
- `identify`: first resolve the method and consumers with the owner, then use
  the matching flow above. Stop if unresolved or parallel staging is unsupported.

For each, bind only an isolated test consumer to the candidate reference. Check
identity and least privilege with a read-only operation. Reject failure or wrong
target without switching. On success, switch the binding, repeat the probe and
restore the previous binding on failure. Retain the original until separately
approved revocation. The checker simulates these binding decisions in memory
with record-specific references, not issuer issuance, real login or live rotation.
No credential values, vault paths or runtime receipts belong here.

`python -B registry/build.py check-retirements` includes the retired-agents
archive outside the active views. `removeOn` is the planned removal deadline
or the recorded removal date for `already-removed`. Ownership is on the registry
row, not inside the frozen historical checker payload. The `needsYou` output is
the Needs-you list: irreversible removal requires Josh's explicit decision;
no date authorises deletion. Preserve the historical records.


## Cloudflare export (JOSA-1102)

`CLOUDFLARE_API_TOKEN=... node registry/cloudflare-export.mjs [--out-dir DIR] [--repos a,b | --repos-file FILE] [--dry-run]` reads Cloudflare with GET requests only and writes one sorted JSON file per area under `registry/cloudflare/` (accounts, zones, dns, access, workers, pages, r2). Any field whose name contains secret, token, key, password or value is stripped recursively; TXT record content is omitted. It prints the I71 list (Workers and Pages projects with no linked GitHub repo, or whose repo is not in the `--repos` list) as JSON on stdout. Workers expose no repo link in the API, so a Worker counts as linked only if it has a `github:owner/name` tag. Opt-in extras (off by default; flags `--worker-source` / `--d1-schema` or env `CLOUDFLARE_EXPORT_WORKER_SOURCE=1` / `CLOUDFLARE_EXPORT_D1_SCHEMA=1`): `--worker-source` GETs each Worker's script content to `workers/<account>/<name>.js`, or `workers/<account>/<name>/<part>` byte-for-byte when a module Worker returns multipart (review it before committing; source can embed secrets that field-name stripping cannot catch); `--d1-schema` runs one fixed `SELECT` on `sqlite_master` per D1 database (the only non-GET call, refused unless a single SELECT) and writes `d1/<account>/<name>.sql` with table-then-index (then view/trigger) DDL only, no data rows. `<account>` is the account ID. Sanitised filenames include a short hash when changed, and duplicate output paths fail the export. The first optional export marks each account directory with `.account-id`; subsequent exports for the same account reuse it. For migration from name-based folders, use a fresh `--out-dir` and retain the old directory separately. A non-empty unmarked destination or mismatched identity is refused before writing, even in dry run; no old files are deleted or silently adopted. Tests: `node --test registry/test-cloudflare-export.mjs`.

Offline restore drill (JOSA-1281): run `node --test registry/test-cloudflare-restore-drill.mjs` with Node.js 24 and `tar`. This packs synthetic fixtures into a tar.gz, unpacks into a fresh directory, verifies SHA-256 checksums, syntax-checks Worker JavaScript without executing it, opens D1 schema in in-memory SQLite, and parses KV key-list fixtures and the R2 bucket inventory. To check an already unpacked synthetic directory, run `node registry/cloudflare-restore-drill.mjs <export-dir>` with the manifest saved at pack time. Use `--write-manifest` only when preparing fixtures. The exporter emits neither a manifest nor KV data, so the drill supplies the synthetic KV fixture under `kv/<account>/<namespace>.json`.

## Documentation register (plan F113, F15)

`registry/docs/` holds one JSON record per documentation area (rules, approvals, Paperclip, hub, backups, mail and so on): `name`, `source`, `owner`, `purpose`, `maxAgeDays`, an optional `checkedOn` and `docs`. A doc can carry its own `checkedOn` (with `"partly": true` for a part check). Each doc names its `repo` (one of `docs_check.REPOS`), a relative `path`, a `kind` (`rules`, `guide`, `runbook`, `agent-instructions` or `generated`) and optional `watches`: paths in the same repository that the doc describes, or `repo//path` in another registered repository. An area with no documents must say what is missing in `gap`. Record places only: no private paths, people, account names or secrets (this repository may be public).

| Command | Output |
| --- | --- |
| `python registry/docs_check.py report --repos-root DIR [--as-of YYYY-MM-DD] [--extra DIR]` | JSON freshness report across every repository checked out under `DIR`. An area is `missing` (a listed file is gone), `gap` (no doc yet), `behind` (a watched path changed after both the doc and `checkedOn`), `broken-links`, `review-due` (never checked, or older than `maxAgeDays`), `unchecked` (repository not available to the run) or `ok`. `nudges` lists one stable key per area that needs its owner. |
| `python registry/docs_check.py map --output registry/views/docs-map.md` | The start-here documentation map, generated from the register only. A test fails if the committed copy is out of date. |
| `python registry/docs_check.py hub-rows --report FILE` | One row per document (title, dates, link) for the hub's Documents page. Run privately: `--extra` adds area records that don't belong in a public repository, such as the private blueprint and Notion pages. |
| `python registry/docs_check.py pr --changed FILE ...` | Pull request warning (workflow `docs-freshness.yml`): a watched path in this repository changed but its doc did not. It warns and never blocks. |

### Dates in each document

One line sits under the title of each guide and runbook:

`_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: live settings)._`

- **Last updated** moves only when the contents change.
- **Last checked** moves only when someone has compared the contents with what the document describes. A part check says what was not checked and is due again within 30 days. "Not yet" means nobody has recorded a check.
- Never move either date to look fresh, and never by a script on its own. The report flags a document whose contents changed after the date written in it, and one whose date is in the future.
- Files that agents load as instructions (`AGENTS.md`, `core.md` and similar), fingerprinted files and generated files carry no line, so nothing extra is loaded and no fingerprint breaks. Their check date is the doc's own `checkedOn` in the area record.

How it stays current:

1. **When code changes:** whoever changes a watched path updates the doc in the same pull request, or, if the doc is still right, moves its "Last checked" date. The PR workflow warns when neither happened.
2. **Every day:** `registry/docs_run.sh` (daily from `docs-freshness.yml` at 07:30 AWST, and inside the weekly run) clones each registered repository it can read, writes `docs_report.json` and, when the check-in-only secret `HUB_CHECKIN_KEY_DOCS_REGISTER` is set, posts a counts-only check-in (agent `docs-register`) to the hub. Public repositories need no token; private ones are read only when the optional read-only secret `DOCS_READ_TOKEN` is set, and are otherwise reported as `unchecked`, never as healthy.
3. **Rechecks:** an area owner reads the docs against what they describe, fixes what is wrong, and moves the "Last checked" date (or the doc's `checkedOn`). A new document starts without a check date, so it shows as due until someone has really checked it.
4. **Installed rule copies** on each agent are checked by the rules canary (ai-rules B9), not here: this register covers the source documents.

Note: editing an area record in a pull request silences that area's PR warning on purpose (it is the explicit "I checked this" signal); reviewers should see `checkedOn` move in the diff.

Notion pages can be listed with `"repo": "notion"`, the 32-character page id as `path` and an optional `title`. They are outside Git, so their freshness rests on `checkedOn` alone (doc status `external`). The three Atlas guides listed here until 31 Dec 2026 are replaced: their weekly refresh is retired and the pages are marked out of date.

## Archive candidates (plan F114)

`python3 registry/archive_candidates.py --branches B.json --prs P.json --tasks T.json [--as-of YYYY-MM-DD] [--format json|markdown]` lists what is safe to archive after 14 days. It reads three JSON files by path and makes no network calls. (`pc/scripts/archive-proposals.mjs` is the older proposal-only script with the same 14-day rule; this one works from files.)

- **Branches:** every pull request for the branch is closed or merged, none is labelled `hold`, the latest close or merge (and `lastCommitDate`, if given) is more than 14 days old. `main`, `master`, `review-base`, `phaseA-estop`, `live`, `--default-branch` and protected branches are never listed. Branches with no pull request are left alone.
- **Tasks:** Paperclip tasks with status `done` or `cancelled`, not labelled `hold`, whose `updatedAt` (else `completedAt`) is more than 14 days old.
- **Default is a dry run.** `--apply` only prints the commands an operator would run (`gh api -X DELETE .../git/refs/heads/<branch>`, and a note for each task); the script never runs them.
- **Weekly:** `registry-weekly.yml` fetches this repo's branches and PRs read-only with the default `GITHUB_TOKEN` (`pull-requests: read`), writes `archive_candidates.json` into the weekly artifact and posts the list as the job summary. It deletes nothing and adds no secrets. To switch it off, remove the "Archive candidates report" step.

Tests: `python3 -B -m unittest registry/test_archive_candidates.py` (run from `registry/`).

### Apply and undo an archive

`archive_execute.py` takes exact branches in `BigSimmo/agent-estate` and exact Paperclip issue UUIDs. It checks each live target against the 14-day inactivity rule. Its preview outputs eligible targets and the reason for each skip. Keep the plan and undo journal in operator-owned storage outside the checkout.

```sh
python3 -B registry/archive_execute.py preview --branch feature/example > "$state/f114-plan.json"
python3 -B registry/archive_execute.py apply "$state/f114-plan.json" "$state/f114-undo.jsonl"
python3 -B registry/archive_execute.py undo "$state/f114-undo.jsonl"
```

For Paperclip, supply `--company COMPANY_UUID` before the subcommand in each invocation, and use `preview --task ISSUE_UUID`. Use the existing guarded HTTPS `PAPERCLIP_API_URL` and an authorized `PAPERCLIP_API_KEY` that resolves to the intended board user. This archives the task in that user's inbox and preserves its status and record. New issue activity can resurface it. GitHub uses the existing `GH_TOKEN` (or `GITHUB_TOKEN`) for API reads and ref creation, and the host's existing Git authentication for branch removal. Run mutations on the designated host with its canonical ESTOP directory at `/var/lib/paperclip-control/`. An active marker or unavailable directory blocks writes.

Apply checks the saved target again and flushes an undo record before issuing each write. A branch receives a verified `f114-archive/` backup tag at its exact tip before removal. A server-side Git lease prevents removing a moved tip. GitHub PR eligibility and hold checks run before deletion, separately from the lease. The journal must contain the Git server's confirmed deletion and matching backup before undo can recreate a branch. Undo makes one restore attempt and records its outcome. Reconcile a deletion or restore with a missing confirmation manually. Keep the backup tags for the required recovery window.

Paperclip task operations require the [conditional server overlay](../vm/proposals/f114-archive/README.md). Preview and apply skip tasks with a stored archive even if later activity resurfaced them. Archive validates the target in the database transaction and returns the exact archive receipt. Undo and rollback cancel the UUID in the durable journal without removing an intervening archive. If the response is lost, use the original journal to undo. Journals created by the earlier unconditional API require manual reconciliation. Keep restored targets out of future apply plans while they need to remain visible.

The weekly report continues to run with read-only credentials. The execution command can be invoked separately with a reviewed target list and existing write credentials. This runner adds no live schedule.

Focused checks from `registry/`: `python3 -B -m unittest test_archive_candidates test_archive_execute`.

## One source of truth checker (plan F87)

`python3 registry/fact_check.py [--root DIR] [--config registry/facts.json] [--strict]` checks that a changeable fact is stated in one owning file and that other docs agree with it. `facts.json` lists each fact: `id`, `owner` (the file that owns it), `regexes` (capture group 1 is the value) and optional `owner_regexes` when the owner words it differently. Seeded facts: morning brief time, quiet hours, agent-estate default branch, PC global job limit default.

Findings: `conflict` (a non-owner file states a different value), `unpointed` (same value, but the file never names the owner), `owner-unresolved` (the owner file no longer states the fact; fix the config or the doc). It is report-only: exit code 0 unless `--strict` is passed. `weekly.sh` runs it and writes `fact_check.json`. Add a fact only after checking the owner file states it; change a value in the owner file, then fix every conflict it reports.

Tests: `python3 -B -m unittest registry/test_fact_check.py` (synthetic docs, plus a check that this repo has no conflicts).

## System ledger

One source of truth for every agent and every piece of work done on the system (asked for by Josh, 20 Dec 2026).

- **Agents** come from this registry (`agents/`, `retired-agents/`). The ledger lists each one with its status, whether it is in Paperclip, its last recorded work and how much it did in the last 7 and 30 days. A name that did work but has no record is flagged under "Work by agents missing from the roster".
- **Work** is collected automatically, so nothing depends on an agent remembering to log it:
  - every change that landed on the main branch of each repository in `ledger/sources.json` (merged pull requests and direct pushes; backup pushes are counted, not listed). Only the first-parent line is walked, so each landed change counts once;
  - the ai-rules estate edit ledger (live PC, VM, cloud and Cloudflare changes). Each import replaces all earlier edit records, so an edit later rolled back or superseded drops out;
  - finished Paperclip tasks, from a Paperclip export written by a Paperclip-side job into `ledger/tasks.jsonl` (`python3 -B registry/ledger.py import-tasks EXPORT.json`). Until that job runs, task-only work shows as "none recorded".
- **Who did it** is read from, in order: an `AUTHOR-AGENT:` line, the branch prefix (`duet/`, `codex/`, `antigravity/`, `claude/` ...), a `Claude-Session:` or `Co-Authored-By:` trailer, then the commit author name. Anything else is `unattributed`; dependabot, GitHub Actions and backup pushes are `automation`. Older agent work made under Josh's own account often shows as `unattributed`.
- **Stored**: `ledger/work.jsonl` (one line per item: date, kind, place, title, agent, task ids). Titles only: no diffs, bodies, mail, people or patient detail; addresses, long numbers and token-like strings are removed and `check` refuses them.
- **Views**: `views/ledger.md` for people, `views/ledger.json` (compact) for the Hub.
- **Where the data lives**: in the private repo BigSimmo/system-ledger (`views/ledger.md`, `views/ledger.json`, `data/`), together with a private mirror of the estate change log (Josh's decision card, 20 Dec 2026 22:13 AWST: "New private ledger repo"). `review-base` holds only the collector, its configuration and tests. That keeps runtime records out of this public repo.
- **Kept current** by the PC scheduled task "System ledger sync" (daily 07:00 AWST), which runs `run.py` in system-ledger. That script uses this collector, merges the PC's estate change log by id, and pushes to system-ledger `main`. Private repo titles are shown there.

| Command | Does |
| --- | --- |
| `python3 -B registry/ledger.py harvest [--since YYYY-MM-DD] [--repo NAME] [--via gh]` | Adds new main-branch work (from the last record minus 3 days, or `start` in `sources.json`). |
| `python3 -B registry/ledger.py import-edits github:BigSimmo/ai-rules/ledger/estate-edits.jsonl` | Adds live edits (rolled-back and superseded ones are skipped). |
| `python3 -B registry/ledger.py import-tasks EXPORT.json` | Adds finished Paperclip tasks, matched to agents by `paperclipId` or the `for` label. |
| `python3 -B registry/ledger.py view [--as-of YYYY-MM-DD]` | Rebuilds both views. |
| `python3 -B registry/ledger.py check` | Validates records and the agent maps. |

Undo: delete `registry/ledger.py`, `registry/ledger/`, `registry/test_ledger.py`, the PC task "System ledger sync" and the system-ledger repo. Only the Hub's Ledger page reads them.
