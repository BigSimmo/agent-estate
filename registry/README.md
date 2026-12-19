# Estate registry

This is the GitHub inventory for the central hub (JOSA-930). Each JSON file in a category describes one item. The relative path is its stable identity. Add or update the item through a pull request. Keep runtime health, run history, account addresses, credentials and any mail or patient content out of these records.

Run from the repository root with Python 3.10 or later. For fingerprints, point at a clean checkout of the exact published ai-rules revision.

| Command | Output |
| --- | --- |
| `python registry/build.py dashboard` | Inventory for the authenticated Hub. Each category has item IDs and names. Mailbox visibility is enforced here. |
| `python registry/build.py paperclip` | Paperclip inventory with provenance and existing Paperclip IDs where available. |
| `python registry/build.py fingerprints --rules-root ../ai-rules` | Canonical rule check-in payload for the Hub: `agent=ai-rules`, `kind=source`, and SHA-256 hashes of the files listed in `rules.json`. Hash UTF-8 file bytes with CRLF converted to LF on all hosts. |
| `python registry/build.py automation-register` | Existing Paperclip checker format. Only records with a `checker` object enter this view. The checker still reads run evidence from JOSA-770. |

Each record needs a `name` and a `source`. Agent and project records can link to a Paperclip object via `paperclipId`. Mailboxes need an explicit `dashboard` boolean. Automation records may carry a host and the cadence reported by their source. The nested `checker` payload preserves the existing automation register job, including its ID, aliases, status, evidence and maximum gap. Adding an inventory record alone never enables a stale alert.

## Connection, credential and browser inventory

- Connections carry an owner, sign-in method and expiry field. The audited
  manifest supplies installed client assignments and authentication methods
  when identifiable. Unknown metadata stays explicit.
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
