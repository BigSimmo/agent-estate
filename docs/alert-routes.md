# Alert routes watch

A small job on the Paperclip VM that makes sure an alert can reach Josh, and tells him if it can't. Josh approved it on 22 Dec 2026.

Every 5 minutes it checks the data disk, the main disk, the emergency stop and when the worker keys run out, tests Telegram and Pushover without sending a message, checks from outside Cloudflare that the hub and the tool gateway answer and that no private page opens without Cloudflare's sign-in, and pings its own Healthchecks.io check. It reads no tasks and it can't start, repair or change anything.

Telegram is required. Pushover and Healthchecks.io are optional: without them the job uses Telegram alone, and each run's log says which are not set up and what that costs. Without Pushover, nothing arrives if Telegram fails. Without Healthchecks.io, nobody is told if the server itself dies or the job can't save its state. One that was set up and later goes missing is still raised as a fault.

It is separate from the sweeper on purpose. The sweeper, and its outside ping, stop while the emergency stop is on, and the server turns that stop on by itself after 10 minutes without the hub. This job keeps running.

## What Josh hears

| Event | Route | When |
| --- | --- | --- |
| Emergency stop on, data disk under 0.5 GB, or a private page that opens without sign-in | Both. Pushover repeats until tapped | Any hour |
| Either disk under 1 GB, disks unreadable, Telegram failing, or the hub not answering or unable to read its stop | Both that work | 07:00 to 21:00 |
| Either disk under 2 GB, a worker key within 14 days of running out, worker key dates that can't be read, Pushover failing, the tool gateway not answering, or no outside signal | Telegram, or Pushover if Telegram is down | 07:00 to 21:00 |
| Fixed (two good checks in a row) | Telegram, or Pushover if Telegram is down | 07:00 to 21:00 |

A route, the hub or the tool gateway must fail twice in a row before it counts as broken. If a route passes its check but refuses a real message, the other route carries the message straight away, and the refusing route must pass a silent test before it is trusted again. Each problem is sent once, and again only if it gets worse. At 06:30 each route gets one silent test. Telegram's is deleted straight away and Pushover's expires after a minute. All wording is fixed in the script, so no task text, error text or stop reason leaves the server.

Each attempt is saved before it is sent, so a disk that fills part-way through can repeat a message only once. If the job can't save its state, it sends nothing and fails its outside check, so one alarm goes out instead of one every 5 minutes.

## Worker key dates

The job reads only the expiry dates in the worker key file, and the shared worker token's date if that token is in use. It warns once for each date, 14 days ahead. A key that has been replaced is still raised until it runs out or is marked revoked, because a worker may still be using it. A missing or empty key file, or a key without a good date, is raised after two passes. It can't tell which key a worker is really using.

## Josh's choices from the hub

If `EDGE_HUB_TOKEN_FILE` names a readable token file, each pass asks the hub's `/api/alert-settings` for his choices: silenced until a date, which route, and daytime only or any hour. Without that setting, nothing is asked, any saved choices are dropped and the table above applies. If the hub gives no answer, the last good copy stays in use. The emergency stop, a data disk under 0.5 GB and the worker key warnings ignore every choice, and a silence never lasts more than 90 days. If his chosen route refuses a message, the other route carries it.

## Healthchecks.io

Three checks, each with a 5-minute period and 15 minutes of grace. Keep the names neutral.

| Check | Alerts |
| --- | --- |
| Hub (exists in the hub's own notes) | Telegram and Pushover at emergency priority |
| Alert routes (new) | Telegram and Pushover at emergency priority |
| Sweeper (new, see `README.md`) | Telegram, and Pushover without a sound |

A check that has never been pinged may never alert, so the install isn't finished until all three show a recent ping. Losing the hub for more than 10 minutes also stops the server's agents, so one fault can raise more than one alarm.

## Paperclip change window

The nightly hold runs from 20:30 inclusive to 03:30 exclusive in Perth. For an immediate one-off exception, Josh can say "Override the Paperclip window for this deployment now" in the acting chat. Apply that scheduling decision immediately, even overnight, under [the project instructions](../AGENTS.md#paperclip-vm-change-window). Check the result and report it. A direct scheduling override cannot run the alert installer overnight. Its separate technical lock requires an existing reviewed exception. If it refuses, report the hold. Never turn a one-off instruction into a shared setting.

Only when Josh explicitly asks for a shared setting across the VM, including the alert installer, use the reviewed branch. This takes effect at merge and requires review time.

- “Suspend the shared Paperclip window for all VM work until 11 pm tonight.” Convert the requested end to Perth time. For example, use `until 2026-12-30T23:00` for that evening. The exception starts at merge and expires at the stated minute.
- “Remove the Paperclip window.” Use `disabled` until restored.
- “Restore the Paperclip window.” Use `normal`. This is also the one-step undo.

Change only the single line in `vm/services/paperclip-window-owner-approval.conf` through a PR to `review-base`. Absence means normal. The owner-approval filename requires independent review and Josh's own exact-head approval under [guard review](guard-review.md). Record the decision and expiry in Paperclip. Never infer an exception from a request to add this feature.

Fetch the merged branch into a trusted checkout and run `bash vm/services/install-alert-routes.sh window` there immediately before relying on the shared setting. During restricted hours the installer asks GitHub directly for the reviewed branch head and reads the policy at that exact commit. Local Git mirrors can lag behind a revocation. A missing file, redirect, network error, rate limit, expired or invalid setting keeps the hold. Recheck after a wait. This command checks timing only. Separate holds and safety checks still apply. It does not start jobs or restart services.

## Install

`vm/services/install-alert-routes.sh` does the install, and undoes it if any step fails. It takes each file from a fixed commit, checks its hash, respects the Paperclip change window and refuses to install while the emergency stop is on, and never replaces a file that is already there and different.

1. Check there is no change hold on the server.
2. Optional: create `/etc/paperclip/alert-routes.env`, owned by root, mode 0600, with `PUSHOVER_APP_TOKEN` and `PUSHOVER_USER_KEY` (both or neither), `HEALTHCHECKS_ALERT_ROUTES_PING_URL`, or all three. It can be added later; the next run picks it up. Take the values from 1Password. Never print them, and never put them on a command line. The Telegram settings are already in `/etc/paperclip/notify.env`, which the sweeper uses too.
3. As root, run the script with `check`, then with `install`. It adds the job, `quiet-hours.mjs` and `quiet-hours.json`, previews the job without sending anything, then turns on the timer. `quiet-hours.mjs` was not on the server on 22 Dec 2026. The server's older `paperclip-ops-common.mjs` works with this job, so it is left alone.
4. It ends with `INSTALLED` only after a real run saved its state, reached every route that is set up and, if set up, pinged the outside watcher. If not, it undoes itself. Run it with `verify` at any time to check the last 10 minutes.

The first run sends each route its silent daily test.

An older version of this job must be removed with its own script's `undo` before this one is installed; `install` refuses to replace it.

Undo: run the script with `undo`. Then pause its Healthchecks.io check, or it will alert.

## Proof

Do these at a time Josh has chosen, because each one makes a sound.

1. Loud test: run the script with `loud-test`. Josh taps the Pushover alert.
2. Telegram blocked (needs Pushover; the script refuses without it): run the script with `block-telegram`, between 07:00 and 21:00. Pushover should arrive within 15 minutes. Run it with `unblock-telegram` and one "fixed" message should follow. This affects only this job, not other Telegram alerts.
3. Watcher: stop the timer for 25 minutes. Healthchecks.io should alert on both routes. Start it again.

## Worker key warning in the sweeper

Until this job is installed, the sweeper itself warns by Telegram before a Paperclip worker key runs out: at 14, 7, 3 and 1 days, and once when it has run out. It reads `/etc/paperclip/worker-keys.json` (seat names and end dates only) and uses the Telegram settings it already has, so it needs no new secret, job or restart. It respects quiet hours, and it says so once if a list it used to read can't be read.

Limits: it stops while the emergency stop is on, and it does not see the older shared worker token. Turn it off with `PAPERCLIP_KEY_WARNING=off`, for example once this job is installed, or both will warn.

## OpenClaw safety guard alert in the sweeper

Each new OpenClaw job checks that OpenClaw's safety guards are loaded and saves the result, then runs whatever the answer. The sweeper reads that file and sends one Telegram message when a guard is missing and one when all are loaded again. "Could not confirm" (OpenClaw slow or unreachable) is sent only if it lasts for a second check or 15 minutes. Messages wait for quiet hours to end.

The file is `/var/lib/paperclip-worker/openclaw-guards.json`. To move it, set `PAPERCLIP_OPENCLAW_GUARDS_FILE` to the same path for the cloud worker and the sweeper; the sweeper's account must be able to read it. If it can't, the sweeper's log line says so under `openclawGuards`. Turn the alert off with `PAPERCLIP_OPENCLAW_GUARD_ALERT=off`.

## OpenClaw version notice in the sweeper

The same saved file carries the OpenClaw version its server reported to the job. The sweeper sends one Telegram message when that version changes, up or down, outside quiet hours. The first version it sees is only remembered, and a check that couldn't read a version changes nothing. It is noticed when the next OpenClaw job runs, not at the moment of the update. Turn it off with `PAPERCLIP_OPENCLAW_VERSION_NOTICE=off`.

It needs the current cloud worker adapters (`run-openclaw.mjs`, `openclaw-dpapi-task.py`) and the sweeper. With only one of them installed, no notice is sent and nothing else changes.

## Closing alert tasks the hub opened

The hub may open a Paperclip task for an alert but not close it, because its key has no run. So the hub publishes a read-only list of cleared alerts at `/api/alerts/cleared`, and the sweeper closes those tasks (`vm/services/paperclip-hub-cleared-alerts.mjs`).

- Off unless the sweeper has `EDGE_HUB_TOKEN_FILE`, the hub key the emergency stop relay already uses. `PAPERCLIP_HUB_CLEARED_ALERTS` is `report` (default, lists only), `on` or `off`.
- It covers silent or failed agents and watched services only, and closes a task only if the list is under 15 minutes old, the alert has been clear for 20 minutes, the task ends with the hub's own mark for that alert, nothing is running on it, no person has changed its status since, and it isn't clinical, in review or waiting on a person. At most 10 a pass. Any doubt leaves it open.
- Undo: set `PAPERCLIP_HUB_CLEARED_ALERTS=off`. A task closed wrongly can be reopened.
