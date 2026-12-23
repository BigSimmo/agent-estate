# Library for the pinned owner wrapper. Load isolation, store, owner and reader-proof helpers first.
function Get-SessionCheckTask([string[]]$Ids) {
    $job=Get-ScheduledTask -TaskPath '\' -TaskName $TrialNames[0] -ErrorAction Stop
    if ($job.Actions.Count -eq 1 -and $job.Actions[0].Execute -ceq $ProbePath) {
        return (Get-ProofTask 0 $ProbePath)
    }
    $action=$job.Actions[0]
    if ($job.TaskName -cne $TrialNames[0] -or $job.TaskPath -cne '\' -or
        $job.Description -cne $TrialTag -or $job.Triggers -or $job.Actions.Count -ne 1 -or
        $action.Execute -cne "$TrialRoot\SwitchboardSession.exe" -or
        $action.Arguments -cne ('0 ' + ($Ids -join ',')) -or $action.WorkingDirectory -ine $TrialRoot -or
        $job.Principal.UserId -notin 'S-1-5-19','LOCAL SERVICE','NT AUTHORITY\LOCAL SERVICE' -or
        $job.Principal.ProcessTokenSidType -ne 'Unrestricted' -or
        $job.Principal.LogonType -ne 'ServiceAccount' -or $job.Principal.RunLevel -ne 'Limited' -or
        $job.Settings.ExecutionTimeLimit -ne 'PT1M') { throw 'Unexpected session task' }
    $job
}

function Get-SessionCheckSettings {
    $definition=[xml](Export-ScheduledTask -TaskPath '\' -TaskName $TrialNames[0] -ErrorAction Stop)
    $settings=$definition.DocumentElement.SelectSingleNode("*[local-name()='Settings']")
    if (!$settings) { throw 'Missing session task settings' }
    $settings.OuterXml
}

function Restore-SessionCheck([string[]]$Ids) {
    Assert-ReaderAdmin
    $expected = if ($Ids.Count -eq 10) { @(Get-TrialSids -All) } else { @(Get-TrialSids) }
    if ($Ids.Count -notin 3, 10 -or $expected.Count -ne $Ids.Count -or @($Ids | Sort-Object -Unique).Count -ne $Ids.Count -or
        ($Ids -join ',') -cne ($expected -join ',')) { throw 'Incorrect reader identity' }
    $job=Get-SessionCheckTask $Ids
    $restore=$job.Actions[0].Execute -cne $ProbePath
    try {
        if ($job.State -in 'Running','Queued') { Stop-ScheduledTask -InputObject $job -ErrorAction Stop }
    } finally {
        if ($job.State -ne 'Disabled') { Disable-ScheduledTask -InputObject $job -ErrorAction Stop | Out-Null }
    }
    if ((Get-SessionCheckTask $Ids).State -ne 'Disabled') { throw 'Unverified session stop' }
    if ($restore) {
        Set-ScheduledTask -TaskPath '\' -TaskName $TrialNames[0] -Action (Get-ProofAction 0 $ProbePath) -ErrorAction Stop | Out-Null
        $original=Get-ProofTask 0 $ProbePath
        if ($original.State -ne 'Disabled') { Disable-ScheduledTask -InputObject $original -ErrorAction Stop | Out-Null }
    }
    Assert-ReaderSetup $Ids
}

function Invoke-SessionCheck([string[]]$Ids) {
    Assert-ReaderSetup $Ids
    Assert-OwnerStopClear
    $job=Get-ProofTask 0 $ProbePath
    if ($job.State -ne 'Disabled' -or $job.Settings.ExecutionTimeLimit -ne 'PT1M') { throw 'Unexpected session baseline' }
    $settings=Get-SessionCheckSettings
    $image="$TrialRoot\SwitchboardSession.exe"
    Assert-TrialPath $image
    $action=New-ScheduledTaskAction -Execute $image -Argument ('0 ' + ($Ids -join ',')) -WorkingDirectory $TrialRoot
    try {
        Set-ScheduledTask -TaskPath '\' -TaskName $TrialNames[0] -Action $action -ErrorAction Stop | Out-Null
        $job=Get-SessionCheckTask $Ids
        if ($job.Actions[0].Execute -cne $image -or $job.State -ne 'Disabled' -or
            (Get-SessionCheckSettings) -cne $settings) { throw 'Unexpected session registration' }
        $before=(Get-ScheduledTaskInfo -InputObject $job -ErrorAction Stop).LastRunTime
        Enable-ScheduledTask -InputObject $job -ErrorAction Stop | Out-Null
        $job=Get-SessionCheckTask $Ids
        if ($job.Actions[0].Execute -cne $image -or $job.State -ne 'Ready') { throw 'Session task was not ready' }
        Assert-OwnerStopClear
        $watch=[Diagnostics.Stopwatch]::StartNew()
        Start-ScheduledTask -InputObject $job -ErrorAction Stop
        do {
            Start-Sleep -Milliseconds 550
            Assert-OwnerStopClear
            $job=Get-SessionCheckTask $Ids
            if ($job.Actions[0].Execute -cne $image) { throw 'Session action changed' }
            $info=Get-ScheduledTaskInfo -InputObject $job -ErrorAction Stop
            if ($watch.Elapsed.TotalSeconds -gt 65) { throw 'Session check timed out' }
        } until ($info.LastRunTime -gt $before -and $job.State -eq 'Ready' -and $info.LastTaskResult -ne 267009)
        if ($info.LastTaskResult -ne 79) { throw 'Session check did not confirm the disabled exchange' }
    } finally {
        try {
            Restore-SessionCheck $Ids
            if ((Get-SessionCheckSettings) -cne $settings) { throw 'Session settings changed' }
        } catch { throw 'Session rollback not verified' }
    }
}
