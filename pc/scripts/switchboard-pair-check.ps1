# Bench library. Load the pinned trial task, desktop, checks, release and permit install helpers first.
function New-TrialPairPlan([string[]]$Ids,[long]$StartMs,[long]$ReplyMs=0) {
    $plans = @(New-TrialTaskPlan $Ids $StartMs)
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $format = "yyyy-MM-dd'T'HH:mm:ss'Z'"
    $start = [DateTimeOffset]::FromUnixTimeMilliseconds($StartMs)
    $second = $start.AddSeconds(360)
    if ($ReplyMs) {
        if ($ReplyMs % 1000 -or $ReplyMs -lt $StartMs+90000 -or $ReplyMs -gt $StartMs+360000) { throw 'Invalid reply opening' }
        $second = [DateTimeOffset]::FromUnixTimeMilliseconds($ReplyMs)
    }
    $secondEpoch = $second.AddSeconds(-3456).ToUnixTimeMilliseconds()
    foreach ($plan in $plans) { $plan.Triggers = @($plan.Triggers[0]) }
    $plans[0].Limit = 'PT12M'
    $plans[0].Triggers[0].EndBoundary = $start.AddMinutes(12).ToString($format,$culture)
    $plans[1].Triggers[0].StartBoundary = $second.ToString($format,$culture)
    $plans[1].Triggers[0].EndBoundary = $second.AddMinutes(5).ToString($format,$culture)
    $plans[1].Action = New-ScheduledTaskAction -Execute $plans[1].Action.Execute -WorkingDirectory $TrialRoot `
        -Argument ('1 ' + ($Ids -join ',') + ' ' + $secondEpoch.ToString($culture))
    [pscustomobject]@{ Tasks=$plans; Epochs=@($StartMs,$secondEpoch); Opens=@($start.AddSeconds(90),$second) }
}

function New-TrialPairEvidenceAcl {
    $acl = New-TrialAcl 'S-1-5-19'
    $acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new('S-1-5-19'))
    $acl
}

function Assert-TrialPairRelease([string[]]$Ids) {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { $desktop = $me.User.Value } finally { $me.Dispose() }
    $senderAcl = New-SessionReleaseAcl @($Ids[1],$Ids[2])
    Assert-SessionReleaseObject "$TrialRoot\SwitchboardSession.exe" (New-SessionReleaseAcl @($Ids[0],$desktop)) 'E9F9F54721268825D2D87CC6B069ED1AD758E66EB0EA38B0BFDA449A85C5A8AD'
    Assert-SessionReleaseObject "$TrialRoot\SwitchboardSendV2.exe" $senderAcl '97EC63A6EAADFCE8DC083DFD921C12EA603BDE7393819567F2BD0BE0187957DE'
    Assert-SessionReleaseObject "$TrialRoot\SwitchboardGuard.exe" (New-SessionReleaseAcl @($Ids[1],$Ids[2],$desktop)) '641AAA6DBF0BDEC9D1BF0EB6F43E72142347A5AD1F2BDCA202747B6CCDF34812'
}

function Read-TrialPairEpoch([switch]$Reply) {
    $marker = "$TrialRoot\preflight-attempt.marker"
    if ($Reply) {
        $marker = "$TrialRoot\preflight-reply.marker"
        if (!(Test-Path -LiteralPath $marker)) { return 0L }
    }
    Assert-SessionReleaseObject $marker (New-TrialPairEvidenceAcl)
    $epoch = [IO.File]::ReadAllText($marker,[Text.Encoding]::ASCII)
    if ($epoch -cnotmatch '\A[1-9][0-9]{12}\z') { throw 'Invalid preflight recovery marker' }
    [long]$epoch
}

function Restore-TrialPairCheck([string[]]$Ids) {
    $ErrorActionPreference = 'Stop'
    Assert-PermitScope $Ids
    $plan = New-TrialPairPlan $Ids (Read-TrialPairEpoch) (Read-TrialPairEpoch -Reply)
    $failures = 0
    foreach ($n in 2,1,0) {
        try {
            $task = Get-OwnedTrialTask $plan.Tasks[$n] $Ids
            try {
                if ($task.State -in 'Running','Queued') { Stop-ScheduledTask -InputObject $task -ErrorAction Stop }
            } finally {
                if ($task.State -ne 'Disabled') { Disable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null }
            }
            $task = Get-OwnedTrialTask $plan.Tasks[$n] $Ids
            if ($task.State -ne 'Disabled') { throw 'Unverified preflight stop' }
            if (!(Test-CurrentAction $task $n $Ids)) {
                $task.Actions = @(Get-TrialExec $n $Ids)
                $task.Triggers = @()
                $task.Settings.ExecutionTimeLimit = 'PT1M'
                $task.Settings.AllowDemandStart = $true
                Set-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
            }
            $task = Get-OwnedTrialTask $plan.Tasks[$n] $Ids
            if ($task.State -ne 'Disabled' -or !(Test-CurrentAction $task $n $Ids)) { throw 'Unverified diagnostic restore' }
        } catch { $failures++ }
    }
    if ($failures) { throw 'Pair preflight rollback not verified' }
    Assert-ReaderSetup $Ids
}

function Enable-TrialPairTask($TaskPlan,[string[]]$Ids,[DateTimeOffset]$Open) {
    Assert-OwnerStopClear
    $task = Get-OwnedTrialTask $TaskPlan $Ids
    if ($task.State -ne 'Disabled' -or (Test-CurrentAction $task $TaskPlan.Number $Ids) -or
        [DateTimeOffset]::UtcNow -ge $Open) { throw 'Temporary preflight task was not ready before its opening' }
    $before = (Get-ScheduledTaskInfo -InputObject $task -ErrorAction Stop).LastRunTime
    Enable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
    $task = Get-OwnedTrialTask $TaskPlan $Ids
    if ($task.State -ne 'Ready') { throw 'Temporary preflight task was not enabled' }
    $before
}

function Wait-TrialPairHost($Plan,[string[]]$Ids) {
    do {
        Assert-OwnerStopClear
        if ((Get-OwnedTrialTask $Plan.Tasks[0] $Ids).State -eq 'Running') { return }
        if ([DateTimeOffset]::UtcNow -ge $Plan.Opens[0]) { throw 'Preflight host did not start in time' }
        Start-Sleep -Milliseconds 700
    } while ($true)
}

function Get-DesktopGuardProcess([string[]]$Ids) {
    $image = "$TrialRoot\SwitchboardGuard.exe"
    $suffix = ' desktop ' + ($Ids -join ',')
    Get-CimInstance Win32_Process -Filter "Name='SwitchboardGuard.exe'" -ErrorAction Stop |
        Where-Object { $_.ExecutablePath -ieq $image -and $_.CommandLine -and
            $_.CommandLine.TrimEnd().EndsWith($suffix,[StringComparison]::Ordinal) }
}

function Assert-PairGuard($Plan,[string[]]$Ids) {
    try { if (@(Get-DesktopGuardProcess $Ids | Where-Object { $_ }).Count -eq 1) { return } } catch {}
    $relay = Get-OwnedTrialTask $Plan.Tasks[0] $Ids
    if ($relay.State -in 'Running','Queued') { Stop-ScheduledTask -InputObject $relay -ErrorAction Stop }
    throw 'Guard unavailable. Remote cancellation unconfirmed. Do not retry.'
}

function Wait-TrialPairSender($Plan,[string[]]$Ids,[int]$Slot,[DateTime]$Before) {
    $sender = 2 - $Slot
    $until = $Plan.Opens[$Slot].AddMinutes(5)
    do {
        Assert-PairGuard $Plan $Ids
        Assert-OwnerStopClear
        $task = Get-OwnedTrialTask $Plan.Tasks[$sender] $Ids
        $hostTask = Get-OwnedTrialTask $Plan.Tasks[0] $Ids
        if ($hostTask.State -eq 'Disabled' -or ($hostTask.State -ne 'Running' -and
            [DateTimeOffset]::UtcNow -ge $Plan.Opens[$Slot])) { throw 'Preflight host was not running' }
        $info = Get-ScheduledTaskInfo -InputObject $task -ErrorAction Stop
        if ($info.LastRunTime -gt $Before -and $task.State -eq 'Ready' -and $info.LastTaskResult -ne 267009) {
            if ($info.LastTaskResult -ne 0) { throw 'Preflight sender failed' }
            Disable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
            if ((Get-OwnedTrialTask $Plan.Tasks[$sender] $Ids).State -ne 'Disabled') { throw 'Preflight sender was not disabled' }
            return
        }
        if ([DateTimeOffset]::UtcNow -ge $until) { throw 'Preflight sender timed out' }
        Start-Sleep -Milliseconds 700
    } while ($true)
}

function Test-TrialPairAnswer([string]$Receipt,[int]$Slot,[long]$Epoch) {
    $direction = @('openclaw-cloud->hermes-local','hermes-local->openclaw-cloud')[$Slot]
    $number = '([0-9]{1,6})'
    $pattern = '\A\{"id":"trial-' + $Epoch + '-' + $Slot + '","index":' + $Slot + ',"direction":"' + $direction +
        '","status":"answered","elapsedMs":' + $number + ',"startMs":' + $number + ',"endMs":' + $number + '\}\n\z'
    if ($Receipt -cnotmatch $pattern) { return $false }
    return [int]$Matches[1] -le 110000 -and [int]$Matches[2] -le [int]$Matches[3] -and [int]$Matches[3] -le 110000
}

function Open-TrialPairAnswer([string[]]$Ids,[int]$Slot,[long]$Epoch) {
    $source = "$TrialRoot\slot-$Slot.json"
    Assert-CheckAcl $source (Get-CheckAcl $Ids[2 - $Slot])
    # Leave only rename sharing. No subsequent reader or writer can change the pinned bytes.
    $file = [IO.File]::Open($source,'Open','Read','Delete')
    try {
        if ($file.Length -lt 1 -or $file.Length -gt 256) { throw 'Expected a preflight answer' }
        $bytes = [byte[]]::new([int]$file.Length)
        for ($offset = 0; $offset -lt $bytes.Length; $offset += $count) {
            $count = $file.Read($bytes,$offset,$bytes.Length-$offset)
            if (!$count) { throw 'Truncated preflight answer' }
        }
        if (!(Test-TrialPairAnswer ([Text.Encoding]::ASCII.GetString($bytes)) $Slot $Epoch)) { throw 'Expected a correlated preflight answer' }
        return $file
    } catch { $file.Dispose(); throw }
}

function Save-TrialPairAnswers([string[]]$Ids,$Plan) {
    $acl = New-TrialPairEvidenceAcl
    $held = @()
    try {
        foreach ($slot in 0,1) {
            if (Test-Path -LiteralPath "$TrialRoot\preflight-slot-$slot.json") { throw 'Preflight evidence already exists' }
            $held += Open-TrialPairAnswer $Ids $slot $Plan.Epochs[$slot]
        }
        foreach ($slot in 0,1) {
            $target = "$TrialRoot\preflight-slot-$slot.json"
            [IO.File]::Move("$TrialRoot\slot-$slot.json",$target)
            Set-Acl -LiteralPath $target -AclObject $acl -ErrorAction Stop
            Assert-SessionReleaseObject $target $acl
        }
    } finally { foreach ($file in $held) { $file.Dispose() } }
}

function Set-TrialPairAction($TaskPlan,[string[]]$Ids) {
    Assert-OwnerStopClear
    $task = Get-OwnedTrialTask $TaskPlan $Ids
    if ($task.State -ne 'Disabled' -or !(Test-CurrentAction $task $TaskPlan.Number $Ids)) { throw 'Diagnostic changed during staging' }
    $task.Actions = @($TaskPlan.Action)
    $task.Triggers = $TaskPlan.Triggers
    $task.Settings.ExecutionTimeLimit = $TaskPlan.Limit
    $task.Settings.AllowDemandStart = $false
    Set-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
    $staged = Get-OwnedTrialTask $TaskPlan $Ids
    if ($staged.State -ne 'Disabled' -or (Test-CurrentAction $staged $TaskPlan.Number $Ids)) { throw 'Unverified preflight staging' }
}

function Invoke-TrialPairCheck([string[]]$Ids,[long]$StartMs=0) {
    $ErrorActionPreference = 'Stop'
    Assert-PermitScope $Ids
    Assert-ReaderSetup $Ids
    Assert-OwnerStopClear
    Assert-TrialPairRelease $Ids
    $marker = "$TrialRoot\preflight-attempt.marker"
    $replyMarker = "$TrialRoot\preflight-reply.marker"
    if ((Test-Path -LiteralPath $marker) -or (Test-Path -LiteralPath $replyMarker)) { throw 'Preflight already attempted' }
    foreach ($slot in 0,1) {
        if (Test-Path -LiteralPath "$TrialRoot\preflight-slot-$slot.json") { throw 'Preflight evidence already exists' }
        Assert-EmptyTrialSlot "$TrialRoot\slot-$slot.json" (Get-CheckAcl $Ids[2 - $slot])
    }
    $open = [DateTimeOffset]::FromUnixTimeSeconds([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + 180)
    if ($StartMs) {
        $open = [DateTimeOffset]::FromUnixTimeMilliseconds($StartMs)
        $remaining = ($open - [DateTimeOffset]::UtcNow).TotalSeconds
        if ($remaining -lt 60 -or $remaining -gt 300 -or $StartMs % 1000) { throw 'Invalid preflight opening' }
    }
    $epoch = $open.ToUnixTimeMilliseconds()
    $plan = New-TrialPairPlan $Ids $epoch
    foreach ($n in 0..2) {
        $task = Get-OwnedTrialTask $plan.Tasks[$n] $Ids
        if ($task.State -ne 'Disabled' -or !(Test-CurrentAction $task $n $Ids)) { throw 'Expected disabled diagnostics' }
    }
    $culture = [Globalization.CultureInfo]::InvariantCulture
    New-ReaderFile $marker (New-TrialPairEvidenceAcl) ([Text.Encoding]::ASCII.GetBytes($epoch.ToString($culture)))
    try {
        foreach ($n in 0,2) { Set-TrialPairAction $plan.Tasks[$n] $Ids }
        $null = Enable-TrialPairTask $plan.Tasks[0] $Ids $open
        Wait-TrialPairHost $plan $Ids
        foreach ($slot in 0,1) {
            if ($slot -eq 1) {
                # Persist the exact recovery plan before changing the second task.
                $next = ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()+30)*1000L
                $reply = [Math]::Max([long]($epoch+90000),[long]$next)
                $plan = New-TrialPairPlan $Ids $epoch $reply
                New-ReaderFile $replyMarker (New-TrialPairEvidenceAcl) ([Text.Encoding]::ASCII.GetBytes($reply.ToString($culture)))
                Set-TrialPairAction $plan.Tasks[1] $Ids
            }
            Assert-PairGuard $plan $Ids
            $before = Enable-TrialPairTask $plan.Tasks[2 - $slot] $Ids $plan.Opens[$slot]
            Wait-TrialPairSender $plan $Ids $slot $before
            $verified = Open-TrialPairAnswer $Ids $slot $plan.Epochs[$slot]
            $verified.Dispose()
        }
    } finally { Restore-TrialPairCheck $Ids }
    Save-TrialPairAnswers $Ids $plan
}
