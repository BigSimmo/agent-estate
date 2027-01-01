# Alert routes watch

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: live install and outside check timing)._

A small job on the Paperclip VM that makes sure an alert can reach Josh, and tells him if it can't. Josh approved it on 22 Dec 2026.

Every 5 minutes it checks the data disk, the main disk, the emergency stop and when the worker keys run out, tests Telegram and Pushover without sending a message, checks from outside Cloudflare that the hub and the tool gateway answer and that no private page opens without Cloudflare's sign-in, and pings its own Healthchecks.io check. It reads no tasks and it can't start, repair or change anything.

Telegram is required. Pushover and Healthchecks.io are optional: without them the job uses Telegram alone, and each run's log says which are not set up and what that costs. Without Pushover, nothing arrives if Telegram fails. Without Healthchecks.io, nobody is told if the server itself dies or the job can't save its state. One that was set up and later goes missing is still raised as a fault.

It is separate from the sweeper on purpose. The sweeper, and its outside ping, stop while the emergency stop is on, and the server turns that stop on by itself after 10 minutes without the hub. This job keeps running.

## What Josh hears

| Event | Route | When |
| --- | --- | --- |
| Emergency stop on, data disk under 0.5 GB, or a private page that opens without sign-in | Both. Pushover repeats until tapped | Any hour |
| A safety service (the guard, the stop relay, the runaway stop or the firewall) a main part of the Paperclip server not working, or a failed or overdue server backup | Both, once | Any hour |
| Either disk under 1 GB, disks unreadable, Telegram failing, or the hub not answering or unable to read its stop | Both that work | 07:00 to 21:00 |
| Either disk under 2 GB, a worker key within 14 days of running out, worker key dates that can't be read, a failed server job that is not a backup or a safety service, services that can't be checked, Pushover failing, the tool gateway not answering, or no outside signal | Telegram, or Pushover if Telegram is down | 07:00 to 21:00 |
| Fixed (two good checks in a row) | Telegram, or Pushover if Telegram is down | 07:00 to 21:00 |

A route, the hub or the tool gateway must fail twice in a row before it counts as broken. If a route passes its check but refuses a real message, the other route carries the message straight away, and the refusing route must pass a silent test before it is trusted again. Each problem is sent once, and again only if it gets worse. At 06:30 each route gets one silent test. Telegram's is deleted straight away and Pushover's expires after a minute. All wording is fixed in the script, so no task text, error text or stop reason leaves the server.

Each attempt is saved before it is sent, so a disk that fills part-way through can repeat a message only once. If the job can't save its state, it sends nothing and fails its outside check, so one alarm goes out instead of one every 5 minutes.

## Worker key dates

The job reads only the expiry dates in the worker key file, and the shared worker token's date if that token is in use. It warns once for each date, 14 days ahead. A key that has been replaced is still raised until it runs out or is marked revoked, because a worker may still be using it. A missing or empty key file, or a key without a good date, is raised after two passes. It can't tell which key a worker is really using.

## Server services and jobs

Added 2 Jan 2027 so that a failed server job no longer needs Josh's PC to be noticed. Each pass reads the watchdog's `status.json` and asks systemd for failed `paperclip*` units. Safety services, main parts, backups and other jobs are told apart and raised separately, so one can't hide another. An answer that is missing or over 30 minutes old is never taken as fine. Each needs three passes in a row (two if the services can't be checked), so a planned restart or one odd run says nothing. Names and error text are never sent.

## Josh's choices from the hub

**The live setup gives this job no hub key.** The sweeper already holds one, so with `PAPERCLIP_ALERT_CHOICES_FILE` set for both services it saves his choices there after each full sweep (every 30 minutes), and this job reads the file. The file holds only the checked choices. If it is missing, more than two hours old, damaged or written by another account, no choice applies and every alert follows the table above. So a new choice, or ending a silence, can take about half an hour to reach the server. Undo: remove the setting from both services; the alert job then ignores the file.

The rest of this section also covers the older direct link, which needs the hub's main key and is not used:

If `EDGE_HUB_TOKEN_FILE` names a readable token file, each pass asks the hub's `/api/alert-settings` for his choices: silenced until a date, which route, and daytime only or any hour. Without that setting, nothing is asked, any saved choices are dropped and the table above applies. If the hub gives no answer, the last good copy stays in use. The emergency stop, a data disk under 0.5 GB and the worker key warnings ignore every choice, and a silence never lasts more than 90 days. If his chosen route refuses a message, the other route carries it.

## Healthchecks.io

Three checks. Hub and Alert routes each have a 5-minute period and 15 minutes of grace. Sweeper follows its own timer: 30 minutes, with 35 minutes of grace (`README.md`). Keep the names neutral.

| Check | Alerts |
| --- | --- |
| Hub (exists in the hub's own notes) | Telegram and Pushover at emergency priority |
| Alert routes (new) | Telegram and Pushover at emergency priority |
| Sweeper (new, see `README.md`) | Telegram, and Pushover without a sound |

A check that has never been pinged may never alert, so the install isn't finished until all three show a recent ping. Losing the hub for more than 10 minutes also stops the server's agents, so one fault can raise more than one alarm.

## Paperclip change window

Removed on 31 Dec 2026: josh, 21:27 AWST, "Remove the Paperclip window." Paperclip server work, the alert installer included, runs at any hour. The installer itself checks only the emergency stop, the files it depends on, the Telegram settings and file hashes. Whoever runs it must first check that no cutover, backup or agent answer is running and that no other change is under way. To bring the hold back, revert PR 661.

## Install

`vm/services/install-alert-routes.sh` does the install, and undoes it if any step fails. It takes each file from a fixed commit, checks its hash and refuses to install while the emergency stop is on, and never replaces a file that is already there and different.

1. Check no cutover or backup is running on the server.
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

## Waiting tasks in the sweeper

Tasks that are blocked, unassigned or without an owner for too long are for the agents to pick up, so Josh gets one line a day after 7 am with a count. Ones found later that day wait for the next day's line. Still sent by name: agent changes, reviews waiting too long, and a first notice whose title touches safety, security, backups, approvals, clinical work, keys, payments or an outage. A repeat of one of those joins the count.

## OpenClaw version notice in the sweeper

The same saved file carries the OpenClaw version its server reported to the job. The sweeper sends one Telegram message when that version changes, up or down, outside quiet hours. The first version it sees is only remembered, and a check that couldn't read a version changes nothing. It is noticed when the next OpenClaw job runs, not at the moment of the update. Turn it off with `PAPERCLIP_OPENCLAW_VERSION_NOTICE=off`.

It needs the current cloud worker adapters (`run-openclaw.mjs`, `openclaw-dpapi-task.py`) and the sweeper. With only one of them installed, no notice is sent and nothing else changes.

## Agent work alerts in the sweeper

Failed agent runs, newly blocked tasks and overdue tasks used to be noticed only by Josh's PC. Each full sweep now counts them from the lists it has already read (`vm/services/paperclip-work-alerts.mjs`), by the PC sorter's own rules:

- 10 or more failed runs within an hour: one Telegram message at any hour, at most once a day, and one message in the daytime when two sweeps in a row are calm.
- Anything smaller is minor. While the PC is on, its morning summary carries it. When the PC is off, the sweeper sends one line with the counts after 07:00.

Only counts and fixed wording are sent, never task names or error text. A list that can't be read never counts as calm. It stops while the emergency stop is on, when agents aren't running anyway. Turn it off with `PAPERCLIP_WORK_ALERTS=off`.

## Closing alert tasks the hub opened

The hub may open a Paperclip task for an alert but not close it, because its key has no run. So the hub publishes a read-only list of cleared alerts at `/api/alerts/cleared`, and the sweeper closes those tasks (`vm/services/paperclip-hub-cleared-alerts.mjs`).

- Off unless the sweeper has `EDGE_HUB_TOKEN_FILE`, the hub key the emergency stop relay already uses. `PAPERCLIP_HUB_CLEARED_ALERTS` is `report` (default, lists only), `on` or `off`.
- It covers silent or failed agents and watched services only, and closes a task only if the list is under 15 minutes old, the alert has been clear for 20 minutes, the task ends with the hub's own mark for that alert, nothing is running on it, no person has changed its status since, and it isn't clinical, in review or waiting on a person. At most 10 a pass. Any doubt leaves it open.
- Undo: set `PAPERCLIP_HUB_CLEARED_ALERTS=off`. A task closed wrongly can be reopened.
