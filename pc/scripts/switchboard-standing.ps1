# DRAFT library for the everyday Switchboard host. Nothing calls it yet.
# Dot-source after the isolation, store, owner, release, desktop-trial and trial-tasks helpers.
# The relay task keeps its trial identity and retries every minute. It ends within seconds while the
# answering half is absent. A refused key is retried only as often as the answering half restarts.

function New-StandingRelayPlan([string[]]$Ids,[DateTimeOffset]$Start) {
    $trigger=New-ScheduledTaskTrigger -Once -At $Start.UtcDateTime -RepetitionInterval (New-TimeSpan -Minutes 1)
    # An explicit UTC boundary keeps the first run independent of the local clock offset.
    $trigger.StartBoundary=$Start.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'",[Globalization.CultureInfo]::InvariantCulture)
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

# Returns the relay task only when every setting matches the diagnostic or the standing plan.
function Get-OwnedStandingRelay([string[]]$Ids) {
    $task=Get-ScheduledTask -TaskPath '\' -TaskName $TrialNames[0] -ErrorAction Stop
    if ($task.Description -cne $TrialTag -or $task.Actions.Count -ne 1 -or
        $task.Principal.UserId -notin 'S-1-5-19','LOCAL SERVICE','NT AUTHORITY\LOCAL SERVICE' -or
        $task.Principal.ProcessTokenSidType -ne 'Unrestricted' -or
        $task.Principal.LogonType -ne 'ServiceAccount' -or $task.Principal.RunLevel -ne 'Limited' -or
        $task.Settings.StartWhenAvailable -ne $false -or $task.Settings.RestartCount -ne 0 -or
        $task.Settings.MultipleInstances -ne 'IgnoreNew') { throw 'Unexpected standing relay identity or settings' }
    if (Test-CurrentAction $task 0 $Ids) { return (Get-TrialTask 0 $Ids) }
    $action=$task.Actions[0]
    if ($action.Execute -cne "$TrialRoot\SwitchboardSession.exe" -or $action.Arguments -cne "0 $($Ids -join ',') trial" -or
        $action.WorkingDirectory -ine $TrialRoot -or @($task.Triggers).Count -ne 1 -or
        $task.Triggers[0].CimClass.CimClassName -ne 'MSFT_TaskTimeTrigger' -or $task.Triggers[0].EndBoundary -or
        $task.Triggers[0].Repetition.Interval -ne 'PT1M' -or $task.Triggers[0].Repetition.Duration -or
        $task.Settings.AllowDemandStart -ne $false -or !(Test-TrialTaskLimit $task.Settings 'PT0S')) {
        throw 'Unexpected standing relay action or schedule'
    }
    $task
}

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
        $task=Get-OwnedStandingRelay $Ids
        if ($task.State -ne 'Disabled' -or (Test-CurrentAction $task 0 $Ids)) { throw 'Unverified standing registration' }
        Assert-OwnerStopClear
        Enable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
        if ((Get-OwnedStandingRelay $Ids).State -notin 'Ready','Running') { throw 'Unverified standing enable' }
    } catch {
        Restore-StandingRelay $Ids
        throw
    }
}

function Restore-StandingRelay([string[]]$Ids) {
    Assert-ReaderAdmin
    Assert-StandingIds $Ids
    # Disable first. It needs no plan, so an unexpected task still ends up off.
    Disable-TrialNamedTasks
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

# Seconds before the next desktop start. A session that lasted ten minutes resets the wait.
# 78 means an earlier answer may still be running, so give it time to end.
function Get-StandingWait([int]$Failures,[int]$ExitCode) {
    $wait=[Math]::Min(900,15 * [Math]::Pow(2,[Math]::Min(6,[Math]::Max(0,$Failures - 1))))
    if ($ExitCode -eq 78) { $wait=[Math]::Max(120,$wait) }
    [int]$wait
}

# The answering half never runs as the owner's Windows user, where the PC agents run: whoever holds this
# half can answer as any agent. It needs its own standard account.
function Assert-StandingAccount([string]$AccountSid,[string]$OwnerSid,[string]$CurrentSid,[bool]$Elevated) {
    foreach ($sid in $AccountSid,$OwnerSid) {
        if ($sid -cnotmatch '\AS-1-5-21(?:-\d+){4}\z') { throw 'Invalid standing account' }
    }
    if ($AccountSid -ceq $OwnerSid) { throw 'The standing host needs its own account' }
    if ($CurrentSid -cne $AccountSid -or $Elevated) { throw 'Run the standing host as its own standard account' }
}

# Each session keeps the same guard as the trial. The emergency stop is checked inside each session, where a
# stop refuses questions without ending the line. Only an ended session is retried: any error that leaves a
# program or a remote answer unconfirmed ends the loop.
function Invoke-StandingDesktop([string]$AccountSid,[string]$OwnerSid,[int]$Rounds=0) {
    $me=[Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $elevated=[Security.Principal.WindowsPrincipal]::new($me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        Assert-StandingAccount $AccountSid $OwnerSid $me.User.Value $elevated
    } finally { $me.Dispose() }
    $failures=0
    for ($round=1; $Rounds -eq 0 -or $round -le $Rounds; $round++) {
        $clock=[Diagnostics.Stopwatch]::StartNew()
        # Start-TrialDesktop allows one launch per run. Here each round follows a confirmed end.
        Remove-Variable -Name TrialDesktopLaunchAttempted -Scope Script -ErrorAction SilentlyContinue
        try { $code=Start-TrialDesktop -SuperviseGuard }
        catch {
            # Both messages are raised only after the pair has been stopped and confirmed.
            if ($_.Exception.Message -notin 'Trial guard exited before desktop shutdown','Trial desktop supervision timed out') { throw }
            $code=1
        }
        if ($clock.Elapsed.TotalMinutes -ge 10) { $failures=0 }
        $failures++
        Start-Sleep -Seconds (Get-StandingWait $failures $code)
    }
}
