# Alert routes watch

A small job on the Paperclip VM that makes sure an alert can reach Josh, and tells him if it can't. Josh approved it on 22 Dec 2026.

Every 5 minutes it checks the data disk, the main disk and the emergency stop, tests Telegram and Pushover without sending a message, and pings its own Healthchecks.io check. It reads no tasks and it can't start, repair or change anything.

It is separate from the sweeper on purpose. The sweeper, and its outside ping, stop while the emergency stop is on, and the server turns that stop on by itself after 10 minutes without the hub. This job keeps running.

## What Josh hears

| Event | Route | When |
| --- | --- | --- |
| Emergency stop on, or data disk under 0.5 GB | Both. Pushover repeats until tapped | Any hour |
| Either disk under 1 GB, disks unreadable, or Telegram failing | Both that work | 07:00 to 21:00 |
| Either disk under 2 GB, Pushover failing, or no outside signal | Telegram, or Pushover if Telegram is down | 07:00 to 21:00 |
| Fixed (two good checks in a row) | Telegram, or Pushover if Telegram is down | 07:00 to 21:00 |

A route must fail twice in a row before it counts as broken. If a route passes its check but refuses a real message, the other route carries the message straight away, and the refusing route must pass a silent test before it is trusted again. Each problem is sent once, and again only if it gets worse. At 06:30 each route gets one silent test. Telegram's is deleted straight away and Pushover's expires after a minute. All wording is fixed in the script, so no task text, error text or stop reason leaves the server.

Each attempt is saved before it is sent, so a disk that fills part-way through can repeat a message only once. If the job can't save its state, it sends nothing and fails its outside check, so one alarm goes out instead of one every 5 minutes.

## Healthchecks.io

Three checks, each with a 5-minute period and 15 minutes of grace. Keep the names neutral.

| Check | Alerts |
| --- | --- |
| Hub (exists in the hub's own notes) | Telegram and Pushover at emergency priority |
| Alert routes (new) | Telegram and Pushover at emergency priority |
| Sweeper (new, see `README.md`) | Telegram and Pushover at normal priority |

A check that has never been pinged may never alert, so the install isn't finished until all three show a recent ping. Losing the hub for more than 10 minutes also stops the server's agents, so one fault can raise more than one alarm.

## Install

1. Check there is no change hold on the server.
2. Create `/etc/paperclip/alert-routes.env`, owned by root, mode 0600, with `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY` and `HEALTHCHECKS_ALERT_ROUTES_PING_URL`. Take the values from 1Password. Never print them, and never put them on a command line. The Telegram settings are already in `/etc/paperclip/notify.env`, which the sweeper uses too.
3. Copy `paperclip-alert-routes.mjs` to `/opt/paperclip/services/`. Check that `paperclip-ops-common.mjs`, `quiet-hours.mjs` and `quiet-hours.json` are already there and match this repository.
4. Copy the `.service` and `.timer` to `/etc/systemd/system/`, then run `sudo systemctl daemon-reload`.
5. Preview it as the service account. This sends nothing: `sudo systemd-run --pipe --wait --collect -p User=paperclip-auto -p EnvironmentFile=/etc/paperclip/paperclip.env -p EnvironmentFile=/etc/paperclip/notify.env -p EnvironmentFile=/etc/paperclip/alert-routes.env /usr/bin/node /opt/paperclip/services/paperclip-alert-routes.mjs --dry-run`. Both routes should show `true`.
6. Run `sudo systemctl enable --now paperclip-alert-routes.timer`.

Undo: `sudo systemctl disable --now paperclip-alert-routes.timer`. Then pause its Healthchecks.io check, or it will alert.

## Proof

Do these at a time Josh has chosen, because each one makes a sound.

1. Loud test: the same command as the preview, with `--loud-test`. Josh taps the Pushover alert.
2. Telegram blocked: use a drop-in for this service that sets a wrong Telegram chat. Pushover should arrive within 15 minutes. Remove the drop-in and one "fixed" message should follow.
3. Watcher: stop the timer for 25 minutes. Healthchecks.io should alert on both routes. Start it again.
