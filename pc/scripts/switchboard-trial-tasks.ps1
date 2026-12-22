# Dot-source from the pinned owner wrapper after the isolation, store and owner helpers.
function New-TrialTaskPlan([string[]]$Ids,[long]$StartMs) {
    if ($StartMs -le 0 -or $StartMs % 1000) { throw 'Trial start must be a positive whole UTC second' }
    $start=[DateTimeOffset]::FromUnixTimeMilliseconds($StartMs)
    $end=$start.AddHours(48)
    $format="yyyy-MM-dd'T'HH:mm:ss'Z'"
    $culture=[Globalization.CultureInfo]::InvariantCulture
    $csv=$Ids -join ','
    foreach ($n in 0..2) {
        $name=if ($n -eq 0) {'SwitchboardSession.exe'} else {'SwitchboardSendV2.exe'}
        $argument=if ($n -eq 0) {"0 $csv trial"} else {"$n $csv " + $StartMs.ToString($culture)}
        $limit=if ($n -eq 0) {'PT48H'} else {'PT4M'}
        $slots=if ($n -eq 0) {0} else {0..49 | Where-Object { $_ % 2 -eq $n % 2 }}
        $triggers=foreach ($slot in $slots) {
            $open=$start.AddSeconds(3456 * $slot)
            $close=if ($n -eq 0) {$end} else {$open.AddMinutes(5)}
            # Let the host read its key and establish the line before the first ask.
            # Leave the five-minute cutoff anchored to the original slot boundary.
            if ($n -ne 0 -and $slot -eq 0) { $open=$open.AddSeconds(90) }
            $trigger=New-ScheduledTaskTrigger -Once -At $open.UtcDateTime
            # An explicit UTC boundary keeps the interval unchanged across clock offset changes.
            $trigger.StartBoundary=$open.ToString($format,$culture)
            $trigger.EndBoundary=$close.ToString($format,$culture)
            $trigger.Enabled=$true
            $trigger
        }
        [pscustomobject]@{
            Number=$n;Limit=$limit;Triggers=@($triggers)
            Action=(New-ScheduledTaskAction -Execute "$TrialRoot\$name" -Argument $argument -WorkingDirectory $TrialRoot)
        }
    }
}

function Test-TrialTaskLimit($Settings,[string]$Limit) {
    try {
        [Xml.XmlConvert]::ToTimeSpan($Settings.ExecutionTimeLimit) -eq [Xml.XmlConvert]::ToTimeSpan($Limit)
    } catch { $false }
}

function Test-TrialTaskBoundary([string]$Actual,[string]$Expected) {
    if ($Actual -cnotmatch '(Z|[+-][0-9]{2}:[0-9]{2})\z') { return $false }
    try {
        [DateTimeOffset]::Parse($Actual,[Globalization.CultureInfo]::InvariantCulture) -eq
            [DateTimeOffset]::Parse($Expected,[Globalization.CultureInfo]::InvariantCulture)
    } catch { $false }
}

function Get-OwnedTrialTask($Plan,[string[]]$Ids) {
    $n=$Plan.Number
    $task=Get-ScheduledTask -TaskPath '\' -TaskName $TrialNames[$n] -ErrorAction Stop
    if (!$task -or $task.TaskName -cne $TrialNames[$n] -or $task.TaskPath -cne '\' -or
        $task.Description -cne $TrialTag -or $task.Actions.Count -ne 1 -or
        $task.Principal.UserId -notin 'S-1-5-19','LOCAL SERVICE','NT AUTHORITY\LOCAL SERVICE' -or
        $task.Principal.ProcessTokenSidType -ne 'Unrestricted' -or
        $task.Principal.LogonType -ne 'ServiceAccount' -or $task.Principal.RunLevel -ne 'Limited' -or
        $task.Settings.StartWhenAvailable -ne $false -or $task.Settings.RestartCount -ne 0 -or
        $task.Settings.MultipleInstances -ne 'IgnoreNew') { throw 'Unexpected trial task identity or settings' }
    if (Test-CurrentAction $task $n $Ids) {
        if ($task.Triggers -or $task.Settings.AllowDemandStart -ne $true -or !(Test-TrialTaskLimit $task.Settings 'PT1M')) {
            throw 'Unexpected diagnostic settings'
        }
        return (Get-TrialTask $n $Ids)
    }
    $action=$task.Actions[0]
    if ($action.Execute -cne $Plan.Action.Execute -or $action.Arguments -cne $Plan.Action.Arguments -or
        $action.WorkingDirectory -ine $TrialRoot -or $task.Triggers.Count -ne $Plan.Triggers.Count -or
        $task.Settings.AllowDemandStart -ne $false -or !(Test-TrialTaskLimit $task.Settings $Plan.Limit)) {
        throw 'Unexpected trial task action or schedule'
    }
    for ($i=0; $i -lt $Plan.Triggers.Count; $i++) {
        $trigger=$task.Triggers[$i]
        $expected=$Plan.Triggers[$i]
        if ($trigger.CimClass.CimClassName -ne 'MSFT_TaskTimeTrigger' -or $trigger.Enabled -ne $true -or
            $trigger.RandomDelay -notin $null,'','PT0S' -or $trigger.Repetition.Interval -or
            !(Test-TrialTaskBoundary $trigger.StartBoundary $expected.StartBoundary) -or
            !(Test-TrialTaskBoundary $trigger.EndBoundary $expected.EndBoundary)) { throw 'Unexpected trial trigger' }
    }
    $task
}

function Restore-TrialTasks([string[]]$Ids,[long]$StartMs) {
    Assert-ReaderAdmin
    $expected=@(Get-TrialSids)
    if ($Ids.Count -ne 3 -or $expected.Count -ne 3 -or @($Ids | Sort-Object -Unique).Count -ne 3 -or
        ($Ids -join ',') -cne ($expected -join ',')) { throw 'Incorrect reader identity' }
    $plans=@(New-TrialTaskPlan $Ids $StartMs)
    $failures=0
    # Disable senders before stopping the host. Keep recovering owned tasks if a peer fails validation.
    foreach ($n in 2,1,0) {
        try {
            $task=Get-OwnedTrialTask $plans[$n] $Ids
            if (!(Test-CurrentAction $task $n $Ids)) {
                try {
                    if ($task.State -in 'Running','Queued') { Stop-ScheduledTask -InputObject $task -ErrorAction Stop }
                } finally {
                    if ($task.State -ne 'Disabled') { Disable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null }
                }
                $task=Get-OwnedTrialTask $plans[$n] $Ids
                if ($task.State -ne 'Disabled') { throw 'Unverified trial stop' }
                $task.Actions=@(Get-TrialExec $n $Ids)
                $task.Triggers=@()
                $task.Settings.ExecutionTimeLimit='PT1M'
                $task.Settings.AllowDemandStart=$true
                Set-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
            }
            $original=Get-OwnedTrialTask $plans[$n] $Ids
            if (!(Test-CurrentAction $original $n $Ids) -or $original.State -ne 'Disabled') { throw 'Unverified diagnostic restore' }
        } catch { $failures++ }
    }
    if ($failures) { throw 'Trial rollback not verified' }
    Assert-ReaderSetup $Ids
}

function Register-TrialTasks([string[]]$Ids,[long]$StartMs) {
    Assert-ReaderSetup $Ids
    Assert-OwnerStopClear
    $plans=@(New-TrialTaskPlan $Ids $StartMs)
    foreach ($image in @($plans | ForEach-Object {$_.Action.Execute} | Sort-Object -Unique)) { Assert-TrialPath $image }
    foreach ($plan in $plans) {
        $task=Get-OwnedTrialTask $plan $Ids
        if ($task.State -ne 'Disabled' -or !(Test-CurrentAction $task $plan.Number $Ids)) { throw 'Expected disabled diagnostics' }
    }
    if ($StartMs -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'Trial start is not in the future' }
    try {
        foreach ($plan in $plans) {
            $task=Get-OwnedTrialTask $plan $Ids
            if ($task.State -ne 'Disabled' -or !(Test-CurrentAction $task $plan.Number $Ids)) { throw 'Diagnostic changed' }
            $task.Actions=@($plan.Action)
            $task.Triggers=$plan.Triggers
            $task.Settings.ExecutionTimeLimit=$plan.Limit
            $task.Settings.AllowDemandStart=$false
            Set-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
            $staged=Get-OwnedTrialTask $plan $Ids
            if ($staged.State -ne 'Disabled' -or (Test-CurrentAction $staged $plan.Number $Ids)) { throw 'Unverified trial registration' }
        }
        foreach ($plan in $plans) {
            Assert-OwnerStopClear
            if ($StartMs -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'Trial start elapsed during registration' }
            $task=Get-OwnedTrialTask $plan $Ids
            if ($task.State -ne 'Disabled' -or (Test-CurrentAction $task $plan.Number $Ids)) { throw 'Trial registration changed' }
            Enable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
            $task=Get-OwnedTrialTask $plan $Ids
            if ($task.State -ne 'Ready' -or (Test-CurrentAction $task $plan.Number $Ids)) { throw 'Unverified trial enable' }
        }
        if ($StartMs -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'Trial start elapsed during registration' }
    } catch {
        Restore-TrialTasks $Ids $StartMs
        throw
    }
}
