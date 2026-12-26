# Library for the everyday Switchboard host.
# Dot-source after the isolation, store, owner, release, desktop-trial and trial-tasks helpers.
# Two scheduled tasks: the relay holds the exchange key as Local Service, and the answering half starts the
# models as its own standard Windows account. Senders are never enabled here.
$StandingName='Estate_Switchboard_Standing_Host'
$StandingTag='Switchboard everyday answering half v1'
$StandingRoot="$TrialRoot\standing"
$StandingNode=$ProbeNode

function ConvertTo-StandingBoundary([DateTimeOffset]$Time) {
    # An explicit UTC boundary keeps the first run independent of the local clock offset.
    $Time.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'",[Globalization.CultureInfo]::InvariantCulture)
}

# The relay retries every minute. It ends within seconds, without reading its key, while the answering half is
# absent. So a refused key is retried only as often as the answering half restarts: see Get-StandingWait.
function New-StandingRelayPlan([string[]]$Ids,[DateTimeOffset]$Start) {
    $trigger=New-ScheduledTaskTrigger -Once -At $Start.UtcDateTime -RepetitionInterval (New-TimeSpan -Minutes 1)
    $trigger.StartBoundary=ConvertTo-StandingBoundary $Start
    $trigger.Enabled=$true
    [pscustomobject]@{
        Trigger=$trigger;Limit='PT0S'
        Action=(New-ScheduledTaskAction -Execute "$TrialRoot\SwitchboardSession.exe" -Argument "0 $($Ids -join ',') trial" -WorkingDirectory $TrialRoot)
    }
}

function Assert-StandingIds([string[]]$Ids) {
    $expected=if ($Ids.Count -eq 10) { @(Get-TrialSids -All) } else { @(Get-TrialSids) }
    if ($Ids.Count -notin 3, 10 -or ($Ids -join ',') -cne ($expected -join ',')) { throw 'Incorrect reader identity' }
}

# One start or stop at a time. A stop turns the tasks off before it waits for this.
function Invoke-StandingLocked([scriptblock]$Action,[int]$WaitMs=0) {
    $lock=[Threading.Mutex]::new($false,'Global\SwitchboardStandingChange')
    try {
        $mine=$false
        try { $mine=$lock.WaitOne($WaitMs) } catch [Threading.AbandonedMutexException] { $mine=$true }
        if (!$mine) { throw 'Another standing start or stop is running' }
        try { & $Action } finally { $lock.ReleaseMutex() }
    } finally { $lock.Dispose() }
}

function Test-StandingTrigger($Trigger,[string]$Interval,[string]$Boundary) {
    if ($Trigger.CimClass.CimClassName -ne 'MSFT_TaskTimeTrigger' -or $Trigger.Enabled -ne $true -or $Trigger.EndBoundary -or
        $Trigger.RandomDelay -notin $null,'','PT0S' -or $Trigger.Repetition.Interval -ne $Interval -or
        $Trigger.Repetition.Duration) { return $false }
    if ($Boundary) { return (Test-TrialTaskBoundary $Trigger.StartBoundary $Boundary) }
    # Without the plan, the schedule must at least be due by now or within minutes.
    try {
        return $Trigger.StartBoundary -cmatch '(Z|[+-][0-9]{2}:[0-9]{2})\z' -and
            [DateTimeOffset]::Parse($Trigger.StartBoundary,[Globalization.CultureInfo]::InvariantCulture) -le [DateTimeOffset]::UtcNow.AddMinutes(5)
    } catch { return $false }
}

# Returns the relay task only when every setting matches the diagnostic or the standing plan.
function Get-OwnedStandingRelay([string[]]$Ids,$Plan) {
    $task=Get-ScheduledTask -TaskPath '\' -TaskName $TrialNames[0] -ErrorAction Stop
    if ($task.Description -cne $TrialTag -or $task.Actions.Count -ne 1 -or
        $task.Principal.UserId -notin 'S-1-5-19','LOCAL SERVICE','NT AUTHORITY\LOCAL SERVICE' -or
        $task.Principal.ProcessTokenSidType -ne 'Unrestricted' -or
        $task.Principal.LogonType -ne 'ServiceAccount' -or $task.Principal.RunLevel -ne 'Limited' -or
        $task.Settings.StartWhenAvailable -ne $false -or $task.Settings.RestartCount -ne 0 -or
        $task.Settings.MultipleInstances -ne 'IgnoreNew') { throw 'Unexpected standing relay identity or settings' }
    if (Test-CurrentAction $task 0 $Ids) {
        if ($Plan) { throw 'The standing relay was replaced' }
        return (Get-TrialTask 0 $Ids)
    }
    $action=$task.Actions[0]
    $boundary=if ($Plan) { $Plan.Trigger.StartBoundary } else { '' }
    if ($action.Execute -cne "$TrialRoot\SwitchboardSession.exe" -or $action.Arguments -cne "0 $($Ids -join ',') trial" -or
        $action.WorkingDirectory -ine $TrialRoot -or @($task.Triggers).Count -ne 1 -or
        !(Test-StandingTrigger @($task.Triggers)[0] 'PT1M' $boundary) -or
        $task.Settings.AllowDemandStart -ne $false -or !(Test-TrialTaskLimit $task.Settings 'PT0S')) {
        throw 'Unexpected standing relay action or schedule'
    }
    $task
}

function Assert-StandingSendersOff {
    foreach ($name in @($AllTrialNames | Where-Object { $_ -cne $TrialNames[0] })) {
        $task=Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object TaskName -CEQ $name
        if ($task -and $task.State -ne 'Disabled') { throw 'A sender task is not disabled' }
    }
}

# Call inside Invoke-StandingLocked.
function Register-StandingRelay([string[]]$Ids) {
    Assert-ReaderAdmin
    Assert-StandingIds $Ids
    # Requires all reader tasks, senders included, to be disabled diagnostics.
    Assert-ReaderSetup $Ids
    Assert-OwnerStopClear
    $plan=New-StandingRelayPlan $Ids ([DateTimeOffset]::UtcNow.AddMinutes(1))
    Assert-TrialPath $plan.Action.Execute
    try {
        $task=Get-OwnedStandingRelay $Ids
        if ($task.State -ne 'Disabled' -or !(Test-CurrentAction $task 0 $Ids)) { throw 'Expected a disabled diagnostic' }
        $task.Actions=@($plan.Action)
        $task.Triggers=@($plan.Trigger)
        $task.Settings.ExecutionTimeLimit=$plan.Limit
        $task.Settings.AllowDemandStart=$false
        Set-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
        $task=Get-OwnedStandingRelay $Ids $plan
        if ($task.State -ne 'Disabled') { throw 'Unverified standing registration' }
        Assert-OwnerStopClear
        Assert-StandingSendersOff
        Enable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
        if ((Get-OwnedStandingRelay $Ids $plan).State -notin 'Ready','Running') { throw 'Unverified standing enable' }
        Assert-StandingSendersOff
    } catch {
        $reason=$_
        try { Restore-StandingRelay $Ids } catch { throw "Standing rollback not verified after: $($reason.Exception.Message)" }
        throw $reason
    }
}

function Restore-StandingRelay([string[]]$Ids) {
    Assert-ReaderAdmin
    # Disable by name first. It needs no identity or plan, so any later failure still leaves the task off.
    Disable-TrialNamedTasks
    if (!$Ids) { $Ids=@(Get-TrialSids) }
    Assert-StandingIds $Ids
    $task=Get-OwnedStandingRelay $Ids
    if (!(Test-CurrentAction $task 0 $Ids)) {
        $task.Actions=@(Get-TrialExec 0 $Ids)
        $task.Triggers=@()
        $task.Settings.ExecutionTimeLimit='PT1M'
        $task.Settings.AllowDemandStart=$true
        Set-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
    }
    Assert-ReaderSetup $Ids
}

# Written once by the administrator, readable by the answering account. It names the owner, the account and the
# owner's own stop files, so a restart under another account can never check that account's empty folders.
function New-StandingConfig([string]$OwnerSid,[string]$AccountSid,[string]$EstopPath,[string]$PauseDir) {
    $config=[ordered]@{version=1;owner=$OwnerSid;account=$AccountSid;estop=$EstopPath;pauses=$PauseDir}
    Assert-StandingConfig ([pscustomobject]$config)
    ConvertTo-Json -InputObject $config -Compress
}

function Assert-StandingConfig($Config) {
    if ((@($Config.PSObject.Properties.Name) -join ',') -cne 'version,owner,account,estop,pauses' -or $Config.version -ne 1) { throw 'Invalid standing settings' }
    foreach ($sid in $Config.owner,$Config.account) {
        if ($sid -isnot [string] -or $sid -cnotmatch '\AS-1-5-21(?:-\d+){4}\z') { throw 'Invalid standing account' }
    }
    if ($Config.owner -ceq $Config.account) { throw 'The standing host needs its own account' }
    foreach ($path in $Config.estop,$Config.pauses) {
        if ($path -isnot [string] -or $path -notmatch '\A[A-Z]:\\[^:*?"<>|/]+[^:*?"<>|/\\]\z' -or [IO.Path]::GetFullPath($path) -cne $path) {
            throw 'Invalid standing stop path'
        }
    }
}

function Read-StandingConfig {
    $file="$StandingRoot\standing.json"
    Assert-TrialPath $file
    $config=[IO.File]::ReadAllText($file) | ConvertFrom-Json
    Assert-StandingConfig $config
    # Only an administrator can have written it.
    Assert-SessionReleaseObject $file (New-TrialAcl $config.account)
    $config
}

# The answering half never runs as the owner's Windows user, where the PC agents run: whoever holds this
# half can answer as any agent. It needs its own standard account.
function Assert-StandingAccount($Config,[string]$CurrentSid,[string[]]$TokenSids) {
    Assert-StandingConfig $Config
    if ($CurrentSid -cne $Config.account) { throw 'Run the standing host as its own account' }
    # A non-elevated administrator still carries this group, marked deny-only.
    if ($TokenSids -contains 'S-1-5-32-544') { throw 'The standing account must not be an administrator' }
}

# Seconds before the next start. A session that lasted ten minutes resets the wait. After twelve quick failures in
# a row, such as an expired key, it tries once an hour, so it recovers by itself without wearing out the key store.
function Get-StandingWait([int]$Failures) {
    if ($Failures -gt 12) { return 3600 }
    [int][Math]::Min(900,15 * [Math]::Pow(2,[Math]::Min(6,[Math]::Max(0,$Failures - 1))))
}

function Write-StandingLog([string]$Text) {
    try {
        $folder=Join-Path $env:LOCALAPPDATA 'switchboard'
        $null=[IO.Directory]::CreateDirectory($folder)
        $file="$folder\standing.log"
        if ((Test-Path -LiteralPath $file) -and (Get-Item -LiteralPath $file).Length -gt 256KB) { Move-Item -LiteralPath $file -Destination "$file.old" -Force }
        [IO.File]::AppendAllText($file,"$([DateTimeOffset]::Now.ToString('o')) $Text`r`n")
    } catch { }
}

# An answer that may still be running at the gateway is recorded on disk by openclaw-answer.mjs. True only when
# nothing is recorded, or the gateway confirms that exact run has ended.
function Test-StandingHoldClear {
    $hold=Join-Path $env:LOCALAPPDATA 'switchboard\openclaw-run.json'
    if (!(Test-Path -LiteralPath $hold -ErrorAction Stop)) { return $true }
    $psi=[Diagnostics.ProcessStartInfo]::new($StandingNode,"--no-addons `"$TrialRoot\release1\vm\switchboard\openclaw-answer.mjs`" confirm-held")
    $psi.WorkingDirectory="$TrialRoot\release1"
    $psi.UseShellExecute=$false
    $psi.CreateNoWindow=$true
    $psi.RedirectStandardInput=$true
    foreach ($name in @($psi.EnvironmentVariables.Keys)) {
        if ($name -notin 'USERPROFILE','LOCALAPPDATA','APPDATA','USERNAME','TEMP','TMP','SystemRoot','ProgramFiles','ProgramData') { $psi.EnvironmentVariables.Remove($name) }
    }
    $process=[Diagnostics.Process]::Start($psi)
    try {
        $process.StandardInput.Close()
        if (!$process.WaitForExit(40000)) { $process.Kill(); return $false }
        return $process.ExitCode -eq 0 -and !(Test-Path -LiteralPath $hold -ErrorAction Stop)
    } finally { $process.Dispose() }
}

# One supervisor for the whole PC. The emergency stop is checked inside each session, where a stop refuses and ends
# answers without ending the line. Any end is retried, because nothing new starts while an earlier program is still
# running or an earlier answer is not confirmed ended. Both are read afresh, so they survive a crash or a restart.
function Invoke-StandingDesktop($Config,[int]$Rounds=0) {
    $me=[Security.Principal.WindowsIdentity]::GetCurrent()
    try { Assert-StandingAccount $Config $me.User.Value @($me.Claims | ForEach-Object { $_.Value }) }
    catch { Write-StandingLog "refused: $($_.Exception.Message)"; throw }
    finally { $me.Dispose() }
    $lock=[Threading.Mutex]::new($false,'Global\SwitchboardStandingAnswering')
    $mine=$false
    try {
        try { $mine=$lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine=$true }
        if (!$mine) { throw 'The standing host is already running' }
        $env:HERMES_ESTOP_PATH=$Config.estop
        $env:HERMES_AGENT_PAUSE_DIR=$Config.pauses
        $failures=0
        for ($round=1; $Rounds -eq 0 -or $round -le $Rounds; $round++) {
            $clock=[Diagnostics.Stopwatch]::StartNew()
            try {
                if (@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count) { $result='waiting: an earlier program is still running' }
                elseif (!(Test-StandingHoldClear)) { $result='waiting: an earlier answer is not confirmed ended' }
                else {
                    # Start-TrialDesktop allows one launch per run. Each round here follows a confirmed end.
                    Remove-Variable -Name TrialDesktopLaunchAttempted -Scope Script -ErrorAction SilentlyContinue
                    # The trial guard only serves the senders, which stay off.
                    $session=Start-TrialDesktop
                    try {
                        $null=$session.Handle # Windows PowerShell loses the exit code without it.
                        Write-StandingLog 'started'
                        $session.WaitForExit()
                        $result="ended with code $($session.ExitCode)"
                    } finally { $session.Dispose() }
                }
            } catch { $result="failed: $($_.Exception.Message)" }
            if ($clock.Elapsed.TotalMinutes -ge 10) { $failures=0 }
            $failures++
            $wait=Get-StandingWait $failures
            Write-StandingLog "$result; next start in $wait seconds"
            Start-Sleep -Seconds $wait
        }
    } finally {
        if ($mine) { $lock.ReleaseMutex() }
        $lock.Dispose()
    }
}

# --- The answering half's own scheduled task ---

function New-StandingTaskPlan([string]$AccountSid) {
    # Starts with Windows. The five-minute repeat restarts it after a crash and does nothing while it runs.
    # A fixed first time lets every later check compare the whole definition exactly.
    $start=[DateTimeOffset]::new(2026,12,26,0,0,0,[TimeSpan]::Zero)
    $repeat=New-ScheduledTaskTrigger -Once -At $start.UtcDateTime -RepetitionInterval (New-TimeSpan -Minutes 5)
    $repeat.StartBoundary=ConvertTo-StandingBoundary $start
    [pscustomobject]@{
        Account=$AccountSid;Boundary=$repeat.StartBoundary
        Arguments="-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$StandingRoot\switchboard-service.ps1`" -ServiceAction Answer"
        Triggers=@((New-ScheduledTaskTrigger -AtStartup),$repeat)
    }
}

function ConvertTo-StandingSid([string]$Name) {
    if ($Name -cmatch '\AS-1-') { return $Name }
    ([Security.Principal.NTAccount]::new($Name)).Translate([Security.Principal.SecurityIdentifier]).Value
}

function Get-StandingTask($Plan) {
    $task=Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object TaskName -CEQ $StandingName
    if (!$task) { return }
    if ($task.Description -cne $StandingTag) { throw 'Unexpected answering task' }
    if ($Plan) {
        $starts=@($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' -and $_.Enabled -eq $true })
        $repeats=@($task.Triggers | Where-Object { Test-StandingTrigger $_ 'PT5M' $Plan.Boundary })
        if ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ine $TrialShell -or $task.Actions[0].Arguments -cne $Plan.Arguments -or
            (ConvertTo-StandingSid $task.Principal.UserId) -cne $Plan.Account -or $task.Principal.LogonType -ne 'Password' -or
            $task.Principal.RunLevel -ne 'Limited' -or @($task.Triggers).Count -ne 2 -or $starts.Count -ne 1 -or $repeats.Count -ne 1 -or
            $task.Settings.MultipleInstances -ne 'IgnoreNew' -or $task.Settings.DisallowStartIfOnBatteries -or $task.Settings.StopIfGoingOnBatteries -or
            !(Test-TrialTaskLimit $task.Settings 'PT0S')) { throw 'Unexpected answering task settings' }
    }
    $task
}

# Called once by the install, and leaves the task off. Windows keeps the account's random password in its own
# protected store, because an administrator can't register a task for another account without one.
function Register-StandingTask($Plan,[string]$Name,[securestring]$Password) {
    $settings=New-ScheduledTaskSettingsSet -Disable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $action=New-ScheduledTaskAction -Execute $TrialShell -Argument $Plan.Arguments
    Register-ScheduledTask -TaskPath '\' -TaskName $StandingName -Description $StandingTag -Action $action -Trigger $Plan.Triggers `
        -Settings $settings -User $Name -Password ([Net.NetworkCredential]::new('',$Password).Password) -RunLevel Limited -ErrorAction Stop | Out-Null
    if ((Get-StandingTask $Plan).State -ne 'Disabled') { throw 'Unverified answering task' }
}

# Turns a task off by name alone and confirms it.
function Disable-StandingTask([string]$Name) {
    $task=Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object TaskName -CEQ $Name
    if (!$task) { return }
    Disable-ScheduledTask -TaskPath '\' -TaskName $Name -ErrorAction Stop | Out-Null
}

function Stop-StandingTask([string]$Name) {
    $task=Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object TaskName -CEQ $Name
    if (!$task) { return }
    # A disabled task does not report that an instance is still running, so always ask it to end.
    Stop-ScheduledTask -TaskPath '\' -TaskName $Name -ErrorAction SilentlyContinue
    if ((Get-ScheduledTask -TaskPath '\' -TaskName $Name -ErrorAction Stop).State -ne 'Disabled') { throw 'Unverified task stop' }
}

# --- Start and stop, for the administrator ---

function Start-StandingService([string[]]$Ids,$Config,[string]$CurrentSid) {
    Assert-ReaderAdmin
    Assert-StandingConfig $Config
    if ($CurrentSid -cne $Config.owner) { throw 'Only the owner starts the standing host' }
    Invoke-StandingLocked {
        if (@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count) { throw 'An answering program is already running' }
        $plan=New-StandingTaskPlan $Config.account
        $task=Get-StandingTask $plan
        if (!$task) { throw 'Not installed' }
        if ($task.State -ne 'Disabled') { throw 'Everyday answering is already on' }
        try {
            Register-StandingRelay $Ids
            Enable-ScheduledTask -TaskPath '\' -TaskName $StandingName -ErrorAction Stop | Out-Null
            if ((Get-StandingTask $plan).State -notin 'Ready','Running') { throw 'Unverified answering task' }
            Start-ScheduledTask -TaskPath '\' -TaskName $StandingName -ErrorAction Stop
            $clock=[Diagnostics.Stopwatch]::StartNew()
            while (!@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count) {
                if ($clock.Elapsed.TotalSeconds -gt 60) { throw "The answering half did not start (Windows result $((Get-ScheduledTaskInfo -TaskPath '\' -TaskName $StandingName).LastTaskResult))" }
                Start-Sleep -Milliseconds 500
            }
        } catch {
            $reason=$_
            try { Undo-StandingStart $Ids } catch { throw "Standing rollback not verified after: $($reason.Exception.Message)" }
            throw $reason
        }
    }
}

# Every step runs even if an earlier one fails, and any failure is reported.
function Undo-StandingStart([string[]]$Ids) {
    $failed=@()
    foreach ($name in $StandingName,$TrialNames[0]) { try { Disable-StandingTask $name } catch { $failed+="$name not disabled" } }
    # End the relay first. Its closed pipe lets the answering half end its own run before anything is forced.
    try { Stop-StandingTask $TrialNames[0] } catch { $failed+='relay not stopped' }
    $clock=[Diagnostics.Stopwatch]::StartNew()
    try { while (@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count -and $clock.Elapsed.TotalSeconds -lt 14) { Start-Sleep -Milliseconds 500 } } catch { }
    # The supervisor waits at least 15 seconds between sessions, so it can't have started another one yet.
    try { Stop-StandingTask $StandingName } catch { $failed+='answering task not stopped' }
    # A forced stop leaves any unconfirmed answer recorded on disk, which blocks the next start until it has ended.
    try { Stop-TrialDesktop $Ids } catch { $failed+=$_.Exception.Message }
    try { Restore-StandingRelay $Ids } catch { $failed+='relay not restored' }
    if ($failed.Count) { throw ('Standing stop incomplete: ' + ($failed -join '; ')) }
}

function Stop-StandingService {
    Assert-ReaderAdmin
    # Off by name before anything that could fail or wait, including a start that is still in progress.
    foreach ($name in $StandingName,$TrialNames[0]) { try { Disable-StandingTask $name } catch { Write-Warning "$name may still be on." } }
    Invoke-StandingLocked -WaitMs 120000 { Undo-StandingStart @(Get-TrialSids) }
}
