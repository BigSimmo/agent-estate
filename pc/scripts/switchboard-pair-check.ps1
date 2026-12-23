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

# Each start time has its own evidence directory and can never be used twice.
function Get-TrialPairRun([long]$Epoch) { "$TrialRoot\preflight-$Epoch" }

function New-TrialPairRun([long]$Epoch) {
    $run = Get-TrialPairRun $Epoch
    if (Test-Path -LiteralPath $run) { throw 'Preflight already attempted' }
    $acl = New-TrialAcl 'S-1-5-19' -Directory
    $acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new('S-1-5-19'))
    $null = [IO.Directory]::CreateDirectory($run,$acl)
    Assert-SessionReleaseObject $run $acl -Directory
}

function Get-LastTrialPairEpoch {
    $names = @(Get-ChildItem -LiteralPath $TrialRoot -Directory -Force -ErrorAction Stop |
        Where-Object { $_.Name -cmatch '\Apreflight-[1-9][0-9]{12}\z' } | ForEach-Object { [long]$_.Name.Substring(10) } | Sort-Object)
    if ($names.Count) { return $names[-1] }
    0L
}

function Assert-TrialPairRelease([string[]]$Ids) {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { $desktop = $me.User.Value } finally { $me.Dispose() }
    $senderIds = @($Ids[1..($Ids.Count - 1)])
    $senderAcl = New-SessionReleaseAcl $senderIds
    Assert-SessionReleaseObject "$TrialRoot\SwitchboardSession.exe" (New-SessionReleaseAcl @($Ids[0],$desktop)) '0C5B184F0C2A47A319F05E493B164C9356D22542E65B3B2442ECBF5D2C82DD8C'
    Assert-SessionReleaseObject "$TrialRoot\SwitchboardSendV2.exe" $senderAcl '6A15833C72B26B078326D45BC9B297B82A0F9E51493BAE40406583F4D0560C47'
    Assert-SessionReleaseObject "$TrialRoot\SwitchboardGuard.exe" (New-SessionReleaseAcl ($senderIds + $desktop)) '01E55DA06BC76832F01625059FBBC2682B38B608CEB9C6C828E67C82A1439FFB'
}

function Read-TrialPairEpoch([long]$Epoch,[switch]$Reply) {
    $marker = "$(Get-TrialPairRun $Epoch)\attempt.marker"
    if ($Reply) {
        $marker = "$(Get-TrialPairRun $Epoch)\reply.marker"
        if (!(Test-Path -LiteralPath $marker)) { return 0L }
    }
    Assert-SessionReleaseObject $marker (New-TrialPairEvidenceAcl)
    $recorded = [IO.File]::ReadAllText($marker,[Text.Encoding]::ASCII)
    if ($recorded -cnotmatch '\A[1-9][0-9]{12}\z' -or (!$Reply -and [long]$recorded -ne $Epoch)) { throw 'Invalid preflight recovery marker' }
    [long]$recorded
}

function Restore-TrialPairCheck([string[]]$Ids,[long]$Epoch=0) {
    $ErrorActionPreference = 'Stop'
    # Disable by name before reading anything that could be missing or torn.
    $failures = 0
    try { Disable-TrialNamedTasks } catch { $failures++ }
    Assert-PermitScope $Ids
    if (!$Epoch) { $Epoch = Get-LastTrialPairEpoch }
    if (!$Epoch) {
        if ($failures) { throw 'Pair preflight rollback not verified' }
        Assert-ReaderSetup $Ids
        return
    }
    try { $plan = New-TrialPairPlan $Ids (Read-TrialPairEpoch $Epoch) (Read-TrialPairEpoch $Epoch -Reply) }
    catch { throw 'Pair preflight rollback not verified' }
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

function Test-TrialPairAnswer([string]$Receipt,[int]$Slot,[long]$Epoch,[switch]$AllowAnyDirection) {
    $allAgents = 'antigravity|claude-cli|codex|dot|grok-bot|hermes-cloud|hermes-local|openclaw-cloud|openclaw-local'
    $direction = if ($AllowAnyDirection) { "(?:$allAgents)->(?:$allAgents)" }
                 else { @('openclaw-cloud->hermes-local','hermes-local->openclaw-cloud')[$Slot] }
    $number = '([0-9]{1,6})'
    $pattern = '\A\{"id":"trial-' + $Epoch + '-' + $Slot + '","index":' + $Slot + ',"direction":"(' + $direction +
        ')","status":"answered","elapsedMs":' + $number + ',"spawned_ms":' + $number + ',"answered_ms":' + $number +
        '(?:,"cpu_pct":(?:100|[0-9]{1,2}))?(?:,"free_mb":[0-9]{1,9})?\}\n\z'
    if ($Receipt -cnotmatch $pattern) { return $false }
    if ($AllowAnyDirection) {
        $parts = $Matches[1] -split '->'
        if ($parts.Count -ne 2 -or $parts[0] -ceq $parts[1]) { return $false }
    }
    return [int]$Matches[2] -le 110000 -and [int]$Matches[3] -le [int]$Matches[4] -and [int]$Matches[4] -le 110000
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
    $run = Get-TrialPairRun $Plan.Epochs[0]
    $held = @()
    try {
        foreach ($slot in 0,1) {
            if (Test-Path -LiteralPath "$run\slot-$slot.json") { throw 'Preflight evidence already exists' }
            $held += Open-TrialPairAnswer $Ids $slot $Plan.Epochs[$slot]
        }
        foreach ($slot in 0,1) {
            $target = "$run\slot-$slot.json"
            [IO.File]::Move("$TrialRoot\slot-$slot.json",$target)
            Set-Acl -LiteralPath $target -AclObject $acl -ErrorAction Stop
            Assert-SessionReleaseObject $target $acl
        }
    } finally { foreach ($file in $held) { $file.Dispose() } }
}

# Move this attempt's own records aside, so that a new start time finds empty slots.
function Save-TrialPairFailure([string[]]$Ids,[long]$Epoch=0) {
    if (!$Epoch) { $Epoch = Get-LastTrialPairEpoch }
    if (!$Epoch) { return }
    $plan = New-TrialPairPlan $Ids $Epoch (Read-TrialPairEpoch $Epoch -Reply)
    foreach ($slot in 0,1) {
        $source = "$TrialRoot\slot-$slot.json"
        if (!(Test-Path -LiteralPath $source) -or (Get-Item -Force -LiteralPath $source).Length -eq 0) { continue }
        Assert-CheckAcl $source (Get-CheckAcl $Ids[2 - $slot])
        $id = '{"id":"trial-' + $plan.Epochs[$slot] + '-' + $slot + '",'
        if (![IO.File]::ReadAllText($source,[Text.Encoding]::ASCII).StartsWith($id,[StringComparison]::Ordinal)) { continue }
        $target = "$(Get-TrialPairRun $Epoch)\failed-slot-$slot.json"
        [IO.File]::Move($source,$target)
        Set-Acl -LiteralPath $target -AclObject (New-TrialPairEvidenceAcl) -ErrorAction Stop
    }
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
    foreach ($slot in 0,1) {
        Assert-EmptyTrialSlot "$TrialRoot\slot-$slot.json" (Get-CheckAcl $Ids[2 - $slot])
    }
    $open = [DateTimeOffset]::FromUnixTimeSeconds([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + 180)
    if ($StartMs) {
        $open = [DateTimeOffset]::FromUnixTimeMilliseconds($StartMs)
        $remaining = ($open - [DateTimeOffset]::UtcNow).TotalSeconds
        if ($remaining -lt 60 -or $remaining -gt 300 -or $StartMs % 1000) { throw 'Invalid preflight opening' }
    }
    $epoch = $open.ToUnixTimeMilliseconds()
    $run = Get-TrialPairRun $epoch
    if (Test-Path -LiteralPath $run) { throw 'Preflight already attempted' }
    $plan = New-TrialPairPlan $Ids $epoch
    foreach ($n in 0..2) {
        $task = Get-OwnedTrialTask $plan.Tasks[$n] $Ids
        if ($task.State -ne 'Disabled' -or !(Test-CurrentAction $task $n $Ids)) { throw 'Expected disabled diagnostics' }
    }
    $culture = [Globalization.CultureInfo]::InvariantCulture
    New-TrialPairRun $epoch
    New-ReaderFile "$run\attempt.marker" (New-TrialPairEvidenceAcl) ([Text.Encoding]::ASCII.GetBytes($epoch.ToString($culture)))
    $passed = $false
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
                New-ReaderFile "$run\reply.marker" (New-TrialPairEvidenceAcl) ([Text.Encoding]::ASCII.GetBytes($reply.ToString($culture)))
                Set-TrialPairAction $plan.Tasks[1] $Ids
            }
            Assert-PairGuard $plan $Ids
            $before = Enable-TrialPairTask $plan.Tasks[2 - $slot] $Ids $plan.Opens[$slot]
            Wait-TrialPairSender $plan $Ids $slot $before
            $verified = Open-TrialPairAnswer $Ids $slot $plan.Epochs[$slot]
            $verified.Dispose()
        }
        $passed = $true
    } finally {
        Restore-TrialPairCheck $Ids $epoch
        if (!$passed) { try { Save-TrialPairFailure $Ids $epoch } catch { Write-Warning 'Run RestorePair to clear the failed slots.' } }
    }
    Save-TrialPairAnswers $Ids $plan
}
