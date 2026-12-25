# PC health numbers sender (B8 F175)

`pc-health-metrics.mjs` collects a few PC numbers and sends them to the hub as the optional `metrics` field of a normal host check-in, so the hub's PC health tile can show disk, CPU, sleep state and helper versions.

**Pairs with the hub PR** in `BigSimmo/edge-platform` ("Hub: accept PC disk, CPU and sleep numbers in check-ins"). Install on the PC **only after that hub change is deployed**; an older hub refuses nothing it does not know, but it would simply ignore the numbers.

## What it sends

Numbers, one enum and short version strings only: `disk_free_pct`, `disk_free_gb` (the tighter of the system drive and `D:` when present), `cpu_pct` (two `os.cpus()` samples about 1 s apart), `uptime_hours`, `sleep_state` (`powercfg /requests`: a SYSTEM or EXECUTION request = `sleep_blocked`, none = `sleep_allowed`, any error = `unknown`) and `helpers` (`node`, `git`, `claude`, `codex`, `gh` from `--version`, 5 s timeout each; a missing one is left out). `missing_drives` lists the letters of expected drives (`EXPECTED_DRIVES`, now `D`) that can't be seen at two looks a second apart: absent, offline or locked. No usernames, no file paths, no process names from powercfg, no patient data. The check-in is `agent: pc-health-metrics`, `kind: host`, `host: paperclip-pc`, `interval_min: 15`.

## Try it (safe)

```
node pc/scripts/pc-health-metrics.mjs            # dry run: prints the JSON body, sends nothing
node pc/scripts/pc-health-metrics.mjs --send     # posts it (needs the token)
```

Options: `--url`, `--agent`, `--host` (or env `EDGE_HUB_CHECKIN_URL`, `PC_HEALTH_AGENT`, `PC_HEALTH_HOST`). The URL must be https. Exit codes: 0 ok, 2 bad arguments, 3 send failed.

## What the hub does with it

The hub (edge-platform `src/pcAlerts.ts`) sends one alert if `D` is missing and one if these reports stop for 45 minutes while the PC is still answering through its tunnel. A PC that is off or asleep raises neither. Keep the installed script, Node and the token file on `C:`, or a missing `D:` stops the reports instead of being named in them.

## Token

Read from env `EDGE_HUB_TOKEN`, or from the first line of the file named by `EDGE_HUB_TOKEN_FILE` (keep that file owner-only). It is never printed or put in the body. Do not put it in the scheduled task's command line.

## Install as a scheduled task (not done by this change)

`powercfg /requests` needs an elevated or SYSTEM account; without it `sleep_state` reads `unknown`. Run these in an elevated PowerShell, adjusting the two paths. The token file holds the hub token and must be readable only by the account that runs the task.

```
$node = (Get-Command node).Source
$script = 'C:\path\to\agent-estate\pc\scripts\pc-health-metrics.mjs'
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$script`" --send"
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'PcHealthMetrics' -Action $action -Trigger $trigger -Principal $principal -Settings $settings
```

Set `EDGE_HUB_TOKEN_FILE` machine-wide (or wrap the call in the existing secret injector, as the backup gate does) so the SYSTEM task can find the token. Check it with `Start-ScheduledTask PcHealthMetrics` and look for the PC tile to show numbers within a minute.

## One-step undo

```
Unregister-ScheduledTask -TaskName 'PcHealthMetrics' -Confirm:$false
```

That stops all sends. The hub tile goes back to "not reported" once the last numbers are 3 hours old. Nothing else on the PC is changed by the script. The `pc-health-metrics` check-in itself shows as stale on the hub about 30 minutes after the last send; the hub can only retire its own proof row, so expect one stale alert after an undo and close it by hand.

## Tests

`node --test pc/scripts/pc-health-metrics.test.mjs` (stub command runner; no real commands, disk reads or network).
