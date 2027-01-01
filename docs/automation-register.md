# Automation register

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: newest cloud jobs)._

The [estate registry](../registry/README.md) is the reviewed source. Update one item in
`registry/automations/` and regenerate this checker's input with
`python registry/build.py automation-register`. The checked-in
`docs/automation-register.json` is a generated copy for the VM deployment.
Paperclip JOSA-770 supplies observed run evidence.

## Register new scheduled jobs

In the PR creating a scheduled job, add its record under `registry/automations/`.
For a job created in an app UI, add the record the same day. Include a
`checker` object when the job is ready for freshness monitoring.

## Fields

| Field | Meaning |
|---|---|
| `id` | Stable kebab-case id. Never reuse an id. |
| `aliases` | Optional. Labels for this job as they appear in the JOSA-770 Schedule directory documents: the 16-hex source id (for example `c0806f4859bc2f20`), the job name, or the whole first cell. Matching is case-insensitive and trimmed. |
| `owner` | Agent name as it appears in Paperclip (the stale issue is assigned to it). |
| `host` | `pc`, `hermes-cloud`, `openclaw-cloud`, `paperclip-vm`, `cloudflare`, `railway`, `github-actions`, `claude-routine`, `codex-automation` (or `unknown`). |
| `schedule` | `cron` (5-field, or `@logon`/`@startup`) and `tz` (`Australia/Perth`, `UTC`, `local`). |
| `purpose` | One line. No patient details, secrets or WA Health content. |
| `maxGapMinutes` | Longest acceptable time between runs, including slack. `unknown` means unmonitored. |
| `firstEvidenceDueAt` | Optional ISO timestamp with offset. For a new job with no evidence, the first alert is due at this fixed time. Once evidence exists, the normal max gap applies. |
| `evidence` | How to tell it ran (log, document, run list, state field). |
| `status` | `active`, `paused` or `retired`. |
| `undo` | The one step that disables or removes it. |

Write `unknown` rather than guessing. Jobs with an unknown `maxGapMinutes` are listed as "unmonitored" in the Overview until someone fills them in.

## How agents add, change or retire a job

1. Open a PR against `review-base` editing the item under `registry/automations/`. Set `status` to `paused` or `retired` when appropriate. Retain retired entries.
2. Update JOSA-770: make sure the job has a row in one of the **Schedule directory** documents with a `Last` time, and add its source id or job name to `aliases`. Say what changed in a comment.
3. Regenerate the checked-in projection with `python registry/build.py automation-register --output docs/automation-register.json`. After merge the sweeper reads it from `review-base` within about 30 minutes. The copy at `/opt/paperclip/automation-register.json` is the fallback; refresh it with a backup and one-step undo when the Automation freshness page says it is older.

## How staleness is detected (cloud, no PC needed)

The Paperclip VM sweeper calls `vm/services/paperclip-automation-checker.mjs` at most every 30 minutes. It reads the register and the JOSA-770 **Schedule directory** documents (read-only; default keys `agents`, `projects`, `windows-a-l`, `windows-m-z`, override with `PAPERCLIP_AUTOMATION_DOC_KEYS`), and for each `active` job compares the newest evidence time with `maxGapMinutes`:

- **Stale:** creates or refreshes one issue `Automation stale: <id>` in Agent Ops, assigned to the owner agent. Never a second issue for the same job. If someone closes it while the job is still late, the page keeps listing it and the alert comes back after seven days, or sooner if the job reports again and then stops.
- **Last run failed:** a job whose newest directory row is recorded as an error is listed under "Last run failed" and alerted like a stale one, never counted as fresh.
- **Never reported:** a job with no evidence at all, no check of its own and no `firstEvidenceDueAt` is listed once under "Can't be monitored yet" on the page. It gets no alert, and an open one is cancelled. After its first report it is watched like any other job. The sweeper state keeps each job's last report under `automationReported`.
- **Alert cancelled by someone:** pauses that job's alert for three days, and the page lists it. After that a failing job gets a new alert. A late one that has not reported since waits seven days (see **Stale**).
- **JOSA-770 closed:** checking continues, and the hub goes back to the backlog at most once a day.
- **No complete check for three hours:** the sweeper withholds its outside success ping (see "Sweeper outside watch" in `README.md`).
- **Fresh again, paused, retired or removed:** the issue is closed with a comment.
- Updates JOSA-770 **Automation freshness** (only when its content changed). The Hub publisher owns **Overview**.

Evidence comes from two places: rows in the Schedule directory documents, and sweeper state for the jobs the VM observes itself. A row is matched to a job by the register `id` or any of its `aliases`. In the live table shape (`| Source and ID | Job | Schedule | State and evidence | Last | Next |`) only the `Last` column counts, read as Perth time when it has no offset, plus `Last trigger <ISO>` text; `Next` and `ok as of` times never count. Tables without a `Last` column use the original `| id | ... ISO time ... |` shape, and a fenced `json` block `{"jobs":{"<id>":{"lastEvidenceAt":"<ISO>"}}}` is also read. For the Codex fleet register, the checker reads the Perth edition timestamp in the publisher's complete JOSA-770 **Overview**. A recent launch, partial edition, or document edit time cannot close its stale issue.

A job with its own check, a `firstEvidenceDueAt`, or an earlier report counts as stale when no evidence is found, unless its `firstEvidenceDueAt` is still in the future. While awaiting first evidence, the checker leaves any existing alert open and lists the deadline in **Automation freshness**.

Refresh Local Chats runs every four hours. The checker uses the server timestamp of the scheduled receipt posted by the responsible account on JOSA-722. This measures run reporting. JOSA-722 tracks Work, ChatGPT and Dot outcomes. If Paperclip cannot read the receipts, the checker holds this job's alert state and continues checking the other jobs.

## Cloud census of real schedules

**Retired 31 Dec 2026:** the register marks `cloud-schedule-census` retired, so this census no longer runs daily. The rest of this section records how it worked.

A Claude scheduled task runs `registry/census.py` daily at 09:10 AWST, with no PC involved. It reads every scheduled GitHub workflow and Claude task, compares them with `registry/automations/`, and writes the private JOSA-770 document `schedule-census`. The checker then:

- uses each job's real last run as evidence, matched by the census id (`gha-<repo>-<workflow>` or `claude-routine-<id>`), which can be a record's id or alias;
- keeps one alert, for `cloud-schedule-census`, listing jobs that run but are not listed here, missed their schedule, failed, or are listed but gone from their scheduler. It closes when the list is clear;
- treats a census over 30 hours old as stale, and refuses one whose digest, format or time is wrong.

On Sundays the task adds two invented jobs (`--drill`); the alert must name both that day and drop them the next.

"Started" on a Claude task proves only that the run began. Systems the census cannot read (now Cloudflare, Supabase, Railway and three GitHub repositories) are named on the Automation freshness page. PC, Codex, ChatGPT, Hermes and OpenClaw schedules still come from the Schedule directory documents.

This repository is public, so a job in a private repository is listed as `github-private-<hash>` with a neutral name. `observe_github.private_id(repo, workflow)` gives the file name.

Undo: set `registry/automations/cloud-schedule-census.json` to `paused`.

## Weekly connector sign-in tests

A Claude scheduled task makes one harmless read through every connector whose `registry/connections/` record names a `testCall`, on Sundays at 10:40 AWST, and writes the private JOSA-770 document `connector-signin-tests` with `registry/signin_tests.py`. It stores only the result: `worked`, `failed` (the service refused the sign-in) or `could not test` (timeout, sleeping PC, or a connector the task does not hold). The checker then:

- keeps one alert, for `connector-signin-tests`, naming each connector that refused the sign-in or that used to work and could not be tested two weekly runs in a row. A refused connector stays on the list until it is seen working, even if a later run could not test it. The alert closes when the list is clear;
- lists every untested connector as not covered on the Automation freshness page, never as working;
- treats a document over nine days old as stale, and refuses one whose digest, format or time is wrong.

After repairing a connector, run the task by hand so its alert closes without waiting a week. Connectors that exist only on the PC stay "could not test".

**Switching it on** (done: the record is now `active`)**:** the record started `paused`. Install `paperclip-connector-signins.mjs`, then the checker, run the task once (`build --first-run`; every later run passes the last document with `--previous`), check the document, and only then set `registry/automations/connector-signin-tests.json` to `active`. Undo: set it back to `paused`.

## Server timers and cron

`vm/services/paperclip-schedule-list.mjs` is built to list this server's timers and cron jobs hourly. It is not installed yet, so `server-schedule-listing` is `paused`. While `server-schedule-listing` is `active`, the checker compares that list with every `paperclip-vm` record (the register's `known` section) by id or alias, then name. A record is expected on the server only if it has a `server-timer-` or `server-cron-` label and is not paused or retired. A record with `"evidenceFrom": "listing"` also takes its last run from the list. A list over 3 hours old is stale, and one that cannot be trusted alerts after a day. Install and undo steps are in `README.md`.

## Cloud and PC job lists

`vm/services/paperclip-cloud-schedule-list.mjs` lists the Hermes Cloud and OpenClaw Cloud jobs every 6 hours. The checker reads a list only when `hermes-cloud-cron-jobs` or `openclaw-cloud-cron-jobs` is `active` and has `"listing": true`; both have it (2 Jan 2027). It compares each list with every record on that host (the register's `known` section) by id or alias, with or without the `hermes-cloud-` or `openclaw-cloud-` prefix, then name. A record on that host is expected in the list unless it is paused or retired. One-shot jobs are never reported as unlisted, gone or not scheduled. A list that could not be read at all is unreadable, and alerts after a day; a partial list reports nothing as gone.

The register also carries `known.pc`, and the checker holds its comparison settings, but no PC list is read: how to upload it is undecided.

## Fleet publisher check-in (JOSA-1282)

In the existing standalone Codex fleet-register job, run the following once after
the current collection, roster refresh and Hub staging. The Paperclip edition
and the Drive export have separate privacy checks. If Drive screening holds the
export, keep it local and evaluate the staged Hub edition against its own checks.

```text
node pc/scripts/publish-fleet-checkin.mjs <absolute local Hub directory>
```

The command uses the installed Hub publisher and the native run verifier. Only
after screening and native preflight does it publish the check digest. It returns
a check-in after independent readback of all 12 sections and a matching native
receipt. Save the exact verified staging file as the next baseline and continue
the existing coordinator review after success. After an ambiguous write, reconcile
all 12 live bodies before permitting a later run. The existing checker closes the
stale alert when it reads the complete new Overview.

Before activation, reconcile the current Agents document against the saved
edition and the next staged edition. The 20 December run held because the live
Agents section had a later retirement annotation. Preserve the full previous
edition. Check that the current native state and the existing retirement record
account for that annotation before using the exact reviewed live Agents body as
the Agents entry in the next working comparison baseline. If the live content
contains another edit or the native state is uncertain, keep the hold. Let the
publisher enforce conditional revisions and verify all 12 bodies.

Keep the existing app timer and original publication instructions as the
rollback. Verify the next native run's receipt and allow the checker to reconcile
the alert. An app restart or delayed scheduler pickup alone is incomplete evidence.

The directory-based pass is held back when any listed document is unreadable, when no evidence row parses, or when no evidence row matches a register id or alias. Direct checks can still reconcile their own alerts. The Edge inbox job uses its own health pulse, Local Chats uses its scheduled receipt, and the ai-rules merge job uses the latest successful scheduled run from GitHub's public Actions API. An unreadable GitHub response holds the merge job's alert state. The daily directory remains the schedule inventory.

Same conventions as the rest of the sweeper: dry run by default (a one-shot run without `--daemon` makes no Paperclip writes), writes need `PAPERCLIP_SWEEPER_WRITER_KEY`, ESTOP stops the sweep, and text is checked by the PHI filter before any write. Settings: `PAPERCLIP_AUTOMATION_REGISTER` (path), `PAPERCLIP_AUTOMATION_DOC_KEYS` (comma-separated document keys), `PAPERCLIP_AUTOMATION_HUB_ISSUE_ID` (if JOSA-770 is not in the open-issue list), `PAPERCLIP_AUTOMATION_CHECK_INTERVAL_MS`, and `PAPERCLIP_AUTOMATION_CHECK=off` to disable.

## Known gaps (19 Dec 2026)

- Hermes Cloud and OpenClaw Cloud job lists are not visible from the repositories; `hermes-cloud-cron-jobs` and `openclaw-cloud-cron-jobs` are placeholders to replace with real entries.
- Most PC tasks have no `maxGapMinutes` evidence wiring yet; the PC-only Codex automation (JOSA-770 fill at 09:35) is the single point that writes their rows. The Windows directory documents carry no run times, so Windows tasks cannot be shown fresh from them yet.
- `owner` for VM jobs is `paperclip-ops`; change it if the Paperclip agent has another name.

## AUD spend meter (JOSA-878)

The existing Paperclip VM sweeper runs the spend meter at 07:00 Perth with
same-day catch-up. It owns the dated `spend-meter-YYYY-MM-DD` documents on
JOSA-770 and adds the same summary to that day's standing Daily brief.
Deploy the two `paperclip-spend-*.mjs` modules beside the sweeper and enable
the meter by setting `PAPERCLIP_SPEND_HUB_ISSUE_ID` to the verified Automation
Hub UUID. The existing sweeper timer remains the only runner. Removing that
setting disables the meter.

The meter uses the Perth calendar month and the RBA's latest published USD
rate. It projects metered usage using elapsed days and keeps already posted
charges fixed. Railway is counted using its net billing-cycle estimate for a
cycle started this month. The separate calendar-month list-price usage is
shown for context. Coverage gaps and excluded amounts are shown in the report.
The meter reconciles exact alert titles across open and closed issues before
creating an unassigned `needs=josh` task once per threshold and month.

- `PAPERCLIP_SPEND_RAILWAY_FILE` accepts a fresh connector snapshot with
  `month`, `asOf`, `bill` (get-bill) and `usage` (get-usage for the Perth
  calendar range). The collector that refreshes this file must have Railway
  billing connector access. A one-off snapshot expires after 24 hours.
  Daily refresh (B12, 20 Dec 2026): a scheduled Claude task with the Railway
  connector writes the JSON to the JOSA-770 document `railway-spend-snapshot`
  at 06:30 AWST; the `paperclip-railway-snapshot-pull` timer (06:45 AWST, then
  hourly) copies it to `/var/lib/paperclip-spend/railway.json`. Set
  `PAPERCLIP_SPEND_RAILWAY_FILE` to that path. Undo: disable the timer and
  remove the setting.
- `PAPERCLIP_VM_COST_FILE` is the existing optional GCP VM export reading.
  The meter requires a same-month, verified-complete, recent reading.
- Cloudflare posted charges, OpenAI organization costs, Composio organization
  usage counts, and Browser Use credit balances use the provider read APIs
  when existing credentials are injected into the process from 1Password.
  Configure `CLOUDFLARE_SPEND_ACCOUNT_ID` and `CLOUDFLARE_BILLING_READ_TOKEN`,
  `OPENAI_COSTS_ADMIN_KEY`, `COMPOSIO_ORG_API_KEY`, or `BROWSER_USE_API_KEY`
  only with an existing authorized account. Store no tokens in the register
  or in the snapshot. Composio usage counts and Browser Use balances do
  not establish month-to-date dollar spend.
- Nous and TinyFish report missing monetary coverage until a verified
  unattended reader is available.
