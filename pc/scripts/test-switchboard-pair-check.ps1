# Mocked preflight. No live scheduler, network, or installation access.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\switchboard-trial-tasks.ps1"
. "$PSScriptRoot\switchboard-pair-check.ps1"
$TrialNames = 'fixture-0','fixture-1','fixture-2'
$TrialRoot = 'C:\Program Files\SwitchboardTrial'
$ids = 'one','two','three'

function New-ScheduledTaskAction($Execute,$WorkingDirectory,$Argument) {
    [pscustomobject]@{Execute=$Execute; Arguments=$Argument; WorkingDirectory=$WorkingDirectory}
}
function New-TrialTaskPlan([string[]]$Ids,[long]$StartMs) {
    foreach ($n in 0..2) {
        [pscustomobject]@{Number=$n; Limit='PT4M'; Action=(New-ScheduledTaskAction "fixture-$n" $TrialRoot $StartMs);
            Triggers=@([pscustomobject]@{StartBoundary='';EndBoundary=''},[pscustomobject]@{StartBoundary='';EndBoundary=''})}
    }
}
function Assert-Case($Condition) { if (!$Condition) { throw 'Synthetic preflight assertion failed' } }
$epoch = 1800000000000L
$plan = New-TrialPairPlan $ids $epoch
Assert-Case ($plan.Epochs[1] + 3456000 -eq $plan.Opens[1].ToUnixTimeMilliseconds())
Assert-Case ($plan.Opens[0].ToUnixTimeMilliseconds() -eq $epoch + 90000)
$fast = New-TrialPairPlan $ids $epoch ($epoch+150000)
Assert-Case ($fast.Opens[1].ToUnixTimeMilliseconds() -eq $epoch+150000)
Assert-Case ($fast.Epochs[1]+3456000 -eq $epoch+150000)
Assert-Case ($fast.Tasks[1].Action.Arguments.EndsWith([string]$fast.Epochs[1]))
Assert-Case (@($plan.Tasks | Where-Object { $_.Triggers.Count -ne 1 }).Count -eq 0)
$receipt = '{"id":"trial-1800000000000-0","index":0,"direction":"openclaw-cloud->hermes-local","status":"answered","elapsedMs":22,"spawned_ms":4,"answered_ms":18,"cpu_pct":40,"free_mb":2048}' + "`n"
Assert-Case (Test-TrialPairAnswer $receipt 0 $epoch)
Assert-Case (Test-TrialPairAnswer ($receipt.Replace(',"cpu_pct":40,"free_mb":2048','')) 0 $epoch)
foreach ($status in 'answered_wrong','unresolved:host_unavailable','not_sent:stopped') {
    Assert-Case (!(Test-TrialPairAnswer ($receipt.Replace('"answered"',('"' + $status + '"'))) 0 $epoch))
}
Assert-Case (!(Test-TrialPairAnswer $receipt 1 $epoch))
Assert-Case (!(Test-TrialPairAnswer $receipt 0 ($epoch + 1000)))

function Assert-PermitScope($Ids) {}
$script:RelayStopped=$false
function Get-DesktopGuardProcess { $null }
function Get-OwnedTrialTask($Plan,$Ids) { [pscustomobject]@{State='Running'} }
function Stop-ScheduledTask($InputObject) { $script:RelayStopped=$true }
try { Assert-PairGuard $plan $ids } catch { if ($_.Exception.Message -notlike 'Guard unavailable*') { throw } }
Assert-Case $script:RelayStopped
function Assert-PairGuard($Plan,$Ids) {}
function Assert-ReaderSetup($Ids) {}
function Assert-OwnerStopClear {}
function Assert-TrialPairRelease($Ids) {}
function Test-Path($LiteralPath) { $false }
function Get-CheckAcl($Id) { $Id }
function Assert-EmptyTrialSlot($Path,$Acl) {}
function New-TrialPairEvidenceAcl { 'admin-only-fixture' }
function New-ReaderFile($Path,$Acl,$Bytes) {
    if ($Path -like '*reply.marker') { $script:ReplyEpoch = [long][Text.Encoding]::ASCII.GetString($Bytes) }
    else { $script:RecordedEpoch = [long][Text.Encoding]::ASCII.GetString($Bytes) }
}
function New-TrialPairRun([long]$Epoch) {}
function Get-LastTrialPairEpoch { $script:RecordedEpoch }
function Read-TrialPairEpoch([long]$Epoch,[switch]$Reply) {
    if ($script:TornMarker) { throw 'Invalid preflight recovery marker' }
    if ($Reply) { $script:ReplyEpoch } else { $script:RecordedEpoch }
}
function Save-TrialPairFailure($Ids,$Epoch) { $script:FailureSaved=$true }
function Get-ScheduledTask($TaskPath,$TaskName) { $script:Tasks[[Array]::IndexOf($TrialNames,$TaskName)] }
function Get-OwnedTrialTask($Plan,$Ids) { $script:Tasks[$Plan.Number] }
function Test-CurrentAction($Task,$Number,$Ids) { $Task.Actions[0].Execute -ceq 'diagnostic' }
function Get-TrialExec($Number,$Ids) { New-ScheduledTaskAction 'diagnostic' $TrialRoot $Number }
function Set-ScheduledTask($InputObject) {}
function Stop-ScheduledTask($InputObject) { if ($InputObject.State -ne 'Disabled') { $InputObject.State='Ready' } }
function Disable-ScheduledTask($InputObject) { $InputObject.State='Disabled' }
function Enable-TrialPairTask($TaskPlan,$Ids,$Open) {
    $script:Started += $TaskPlan.Number
    $script:Tasks[$TaskPlan.Number].State='Running'
    [DateTime]::UtcNow
}
function Wait-TrialPairHost($Plan,$Ids) {}
function Wait-TrialPairSender($Plan,$Ids,$Slot,$Before) {
    if ($script:Failure -eq 'sender' -and $Slot -eq 0) { throw 'Fixture sender failed' }
    $script:Tasks[2 - $Slot].State='Disabled'
}
function Open-TrialPairAnswer($Ids,$Slot,$Epoch) {
    if ($script:Failure -eq 'receipt' -and $Slot -eq 0) { throw 'Fixture receipt failed' }
    [IO.MemoryStream]::new()
}
function Save-TrialPairAnswers($Ids,$Plan) {
    Assert-Baseline
    $script:Archived=$true
}
function Assert-Baseline {
    foreach ($task in $script:Tasks) {
        Assert-Case ($task.State -eq 'Disabled' -and $task.Actions[0].Execute -ceq 'diagnostic' -and
            $task.Settings.ExecutionTimeLimit -eq 'PT1M' -and $task.Settings.AllowDemandStart)
    }
}

foreach ($case in 'none','sender','receipt') {
    $script:ReplyEpoch=0L
    $script:Started=@()
    $script:Archived=$false
    $script:FailureSaved=$false
    $script:Failure=$case
    $script:Tasks=@(foreach ($n in 0..2) {
        [pscustomobject]@{State='Disabled'; Actions=@((Get-TrialExec $n $ids)); Triggers=@();
            Settings=[pscustomobject]@{ExecutionTimeLimit='PT1M';AllowDemandStart=$true}}
    })
    $errorText = ''
    try { Invoke-TrialPairCheck $ids } catch { $errorText = $_.Exception.Message }
    Assert-Baseline
    if ($case -eq 'none') { Assert-Case (!$errorText -and $Archived -and ($Started -join ',') -ceq '0,2,1' -and $ReplyEpoch -gt $RecordedEpoch) }
    else { Assert-Case ($errorText -ceq "Fixture $case failed" -and !$Archived -and ($Started -join ',') -ceq '0,2') }
    Assert-Case ($FailureSaved -eq ($case -ne 'none'))
    # A second restore must leave an already restored baseline intact.
    Restore-TrialPairCheck $ids
    Assert-Baseline
}
# A torn marker fails the restore but still leaves every named task disabled.
$script:TornMarker=$true
foreach ($task in $script:Tasks) { $task.State='Running' }
$errorText = ''
try { Restore-TrialPairCheck $ids $epoch } catch { $errorText = $_.Exception.Message }
Assert-Case ($errorText -ceq 'Pair preflight rollback not verified')
Assert-Case (@($script:Tasks | Where-Object { $_.State -ne 'Disabled' }).Count -eq 0)
'PASS mocked correlated pair, failure gating and disabled restore'
