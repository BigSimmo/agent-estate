# PC door as a Windows startup task (F68)

`install-pc-door-service.ps1` registers the Dot PC door (`dot-pc-door\server.py` in ai-rules, not edited here) as a Task Scheduler startup task `Estate_PC_Door`, the same wrapper the other PC jobs use. `-WhatIf` is the default: nothing changes without `-Apply`.

Install: `pwsh -File install-pc-door-service.ps1 -DoorPath <path to server.py>` (preview), then add `-Apply`. Any existing task of that name is exported to `%USERPROFILE%\Backups\pc-door-service` first.
Undo: `pwsh -File uninstall-pc-door-service.ps1 -Apply` (backs up, stops and removes the task; the door file is untouched). The install prints the exact undo and restore commands.
Tests: `node --test pc/scripts/test-pc-door-service-scripts.mjs` (static checks; PowerShell not needed).
