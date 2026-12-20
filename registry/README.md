# Estate registry

This is the GitHub inventory for the central hub (JOSA-930). Each JSON file in a category describes one item. The relative path is its stable identity. Add or update the item through a pull request. Keep runtime health, run history, account addresses, credentials and any mail or patient content out of these records.

Run from the repository root with Python 3.10 or later. For fingerprints, point at a clean checkout of the exact published ai-rules revision.

| Command | Output |
| --- | --- |
| `python registry/build.py dashboard` | Inventory for the authenticated Hub. Each category has item IDs and names. Mailbox visibility is enforced here. |
| `python registry/build.py paperclip` | Paperclip inventory with provenance and existing Paperclip IDs where available. |
| `python registry/build.py fingerprints --rules-root ../ai-rules` | Canonical rule check-in payload for the Hub: `agent=ai-rules`, `kind=source`, and SHA-256 hashes of the files listed in `rules.json`. Hash UTF-8 file bytes with CRLF converted to LF on all hosts. |
| `python registry/build.py automation-register` | Existing Paperclip checker format. Only records with a `checker` object enter this view. The checker still reads run evidence from JOSA-770. |
| `python registry/build.py status [--as-of YYYY-MM-DD]` | Compact status for the Hub dashboard (JOSA-1043): `generatedAt`, `counts` (total, expiring30, expiring14, expired, retired, stale) and `items` with owner, expectedVersion, expiresOn, checkedOn and stale. Credentials are counted only, never listed. The date defaults to today in Perth (+08:00). The committed copy is `registry/views/status.json`; regenerate it with `--as-of <date> --output registry/views/status.json` (a test fails if it is out of date or over 20 KB). |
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
- Gemini CLI and Copilot CLI registry records are archived under
  `retired-agents/`; neither appears in active views. The installed
  configurations are outside this move. Grok Bot stays listed as paused
  with its documented recovery path under JOSA-932. Antigravity stays active.

## Incidents

`registry/incidents/` holds one JSON record per incident: `name`, `source`, `owner`, `openedOn`, `status` (`open` or `closed`) and, for closed incidents, `closedOn`. A missing owner, other status, or a closed record without `closedOn` fails to load. The folder may be empty or absent. Incidents are a separate register: they are excluded from the `status`, `dashboard` and `paperclip` views. Keep patient detail and credentials out of incident records. Synthetic examples for tests live in `registry/fixtures/incidents/`.

## Data map

`registry/data-map/` records where each kind of information lives, never what it contains. Fields: `name`, `source`, `location`, `infoKind`, `owner` and `privacyClass` (`public`, `internal`, `private`, `work-mail` or `patient`). Loading fails on any other class, and on any string value that has an `@` sign or a run of six or more digits. Write locations as places only: no sample content, people, numbers, subjects or file names. Like incidents, the data map is excluded from the `status`, `dashboard` and `paperclip` views.

## Inventory and existing consumers

- [Adapter manifest](https://github.com/BigSimmo/ai-rules/blob/main/adapter-manifest.json) lists client rule-loading paths and evidence. Use the registry for the estate roster and reference fingerprints. Keep the manifest for adapter installation, reviewed hashes and rollout checks.
- [MCP manifest](https://github.com/BigSimmo/ai-rules/blob/main/mcp/manifest.json) describes per-client routing and boundaries. Use the registry for connection inventory. Keep the manifest for routing, permissions, and validation.
- [Automation register](https://github.com/BigSimmo/agent-estate/blob/review-base/docs/automation-register.md) supplies the current checker runtime format. Generate the production input from this registry before changing the VM checker path. Verify all existing jobs by ID and preserve their schedules, aliases and freshness conditions during the cutover. Keep the preceding operational artifact for one-step recovery.
- [JOSA-770](https://paperclip.joshsimpson.me/JOSA/issues/JOSA-770) contains the Schedule directory evidence. The registry incorporates its dated agent and project inventory and the observed Windows estate tasks. Schedule estimates, missing Windows rows, legacy relay rows and unidentified runtimes still need reconciliation. A recorded item is an inventory claim, with its source, and does not imply a fresh check-in.
- [Edge Hub](https://github.com/BigSimmo/cloudflare-edge-hub/blob/phaseA-estop/HUB.md) keeps observed health in D1. Join inventory and check-ins by stable ID, and show missing evidence distinctly from healthy state. Keep the generated inventory behind the same existing Access policy as the summary.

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

`CLOUDFLARE_API_TOKEN=... node registry/cloudflare-export.mjs [--out-dir DIR] [--repos a,b | --repos-file FILE] [--dry-run]` reads Cloudflare with GET requests only and writes one sorted JSON file per area under `registry/cloudflare/` (accounts, zones, dns, access, workers, pages, r2). Any field whose name contains secret, token, key, password or value is stripped recursively; TXT record content is omitted. It prints the I71 list (Workers and Pages projects with no linked GitHub repo, or whose repo is not in the `--repos` list) as JSON on stdout. Workers expose no repo link in the API, so a Worker counts as linked only if it has a `github:owner/name` tag. Opt-in extras (off by default; flags `--worker-source` / `--d1-schema` or env `CLOUDFLARE_EXPORT_WORKER_SOURCE=1` / `CLOUDFLARE_EXPORT_D1_SCHEMA=1`): `--worker-source` GETs each Worker's script content to `workers/<account>/<name>.js`, or `workers/<account>/<name>/<part>` byte-for-byte when a module Worker returns multipart (review it before committing; source can embed secrets that field-name stripping cannot catch); `--d1-schema` runs one fixed `SELECT` on `sqlite_master` per D1 database (the only non-GET call, refused unless a single SELECT) and writes `d1/<account>/<name>.sql` with table-then-index (then view/trigger) DDL only, no data rows. `<account>` is the sanitised account name (name plus id if two accounts share a name); names changed by sanitising get a short hash so paths never collide. Tests: `node --test registry/test-cloudflare-export.mjs`.

Offline restore drill (JOSA-1281): run `node --test registry/test-cloudflare-restore-drill.mjs` with Node.js 24 and `tar`. This packs synthetic fixtures into a tar.gz, unpacks into a fresh directory, verifies SHA-256 checksums, syntax-checks Worker JavaScript without executing it, opens D1 schema in in-memory SQLite, and parses KV key-list fixtures and the R2 bucket inventory. To check an already unpacked synthetic directory, run `node registry/cloudflare-restore-drill.mjs <export-dir>` with the manifest saved at pack time. Use `--write-manifest` only when preparing fixtures. The exporter emits neither a manifest nor KV data, so the drill supplies the synthetic KV fixture under `kv/<account>/<namespace>.json`.
