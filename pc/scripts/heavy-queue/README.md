# Heavy job queue

Only one heavy job runs on Josh's PC at a time, so the PC stays usable. Item 59 of the 60 additions (approved 24 Dec 2026).

- A second heavy job waits its turn, for at most 2 hours, then runs anyway: a late backup is better than none.
- The turn is a named pipe held open by the running job. Windows drops it if that job crashes, so nothing goes stale.
- Heavy jobs run at below-normal priority. Each keeps its own time limit, counted from when it starts.
- If the turn can't be taken because of a fault, the job runs anyway. If its entry in `heavy-jobs.json` is missing, it doesn't run, the task shows a failure and the log says why.

## Install (PC, no administrator rights)

1. `powershell -NoProfile -ExecutionPolicy Bypass -File install-heavy-queue.ps1` is a preview. It changes nothing and says why any task is left alone.
2. Add `-Apply`. Files go to `%LOCALAPPDATA%\heavy-queue`; each task is backed up there first, then only its action and time limit change.
3. Check: `Get-ScheduledTask 'Estate_Codex_Store_Compact'` shows `wscript.exe`. Then run the two made-up jobs below.

Never touched: tasks that are switched off, run as administrator, or run while signed out. An administrator task must not run
files that can be edited without administrator rights.

`heavy-tasks.json` lists the tasks. Left out on purpose:

- Hermes jobs (`Hermes_Nightly_Backup`, `Hermes_Nightly_Encrypted_Backup`, `Estate_Hermes_StateDB_Compact`): add after the Switchboard trial.
- `Estate monthly real restore drill`: it must not be cut short, and its first real run is 1 January 2027.
- Small checks and watchdogs: they must run on time.

## Check with two made-up jobs

In two windows, within 20 seconds of each other:

```
node "%LOCALAPPDATA%\heavy-queue\heavy-queue.mjs" run --name made-up-1 -- powershell -NoProfile -Command "Start-Sleep 20"
node "%LOCALAPPDATA%\heavy-queue\heavy-queue.mjs" run --name made-up-2 -- powershell -NoProfile -Command "Start-Sleep 5"
```

`heavy-queue.log` must show made-up-2 waiting for made-up-1, then starting after it ends. `heavy-queue.mjs status` says what is running.
Agents can put any other heavy job behind the same queue with `run --name <label> -- <program> <arguments>`.

## Switch off or undo

- Pause the queue: create an empty file `%LOCALAPPDATA%\heavy-queue\heavy-queue.off`. Jobs then run at their usual times.
- Undo: `install-heavy-queue.ps1 -Undo` puts back each task's own command and time limit, and keeps any later change to its schedule. A task whose command was changed since is left as it is. The full backups stay in `task-backups`.
- After changing a queued task's own command, undo first, then apply again. Its command is held in `heavy-jobs.json`.

## Limit

If Task Scheduler ends a queued task by hand, the job it started may carry on until it finishes. End the job itself in Task Manager.

Tests: `node --test heavy-queue.test.mjs` (made-up jobs; the installer runs against a stand-in scheduler).
