# Synthetic file and task operations only. All live entry points are stubbed.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
. "$PSScriptRoot\switchboard-reader-proof.ps1"
. "$PSScriptRoot\switchboard-release.ps1"
. "$PSScriptRoot\switchboard-permit-install.ps1"

function Check([bool]$Ok) { if (!$Ok) { throw 'Synthetic permit check failed' } }
function Refuse([scriptblock]$Action,[string]$Message) {
    try { $null = & $Action } catch { Check ($_.Exception.Message -ceq $Message); return }
    throw 'Expected synthetic permit refusal'
}

$taskIds = @('S-1-5-87-1-2-3-4-5','S-1-5-87-1-2-3-4-6','S-1-5-87-1-2-3-4-7')
$desktop = 'S-1-5-21-1-2-3-1001'
$hash = 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD'
$pin = @{ Source='C:\Synthetic\fixture';Hash=$hash }
$manifest = @{ 'pc-send-checked.mjs'=$pin;'SwitchboardGuard.exe'=$pin;'SwitchboardSendV2.exe'=$pin }
$script:mockFiles = @{}
$script:created = @()
$script:mismatch = ''
function Assert-ReaderAdmin {}
function Get-TrialSids { $taskIds }
function Assert-TrialPath($Path) {}
function Get-Acl($LiteralPath) { 'synthetic root ACL' }
function Test-TrialAcl($Actual,$Reader,[switch]$Directory) { $Directory -and $Reader -ceq 'S-1-5-19' }
function Test-Path($LiteralPath,$PathType) { $script:mockFiles.ContainsKey($LiteralPath) }
function Assert-SessionReleaseObject($Path,$Acl,$Hash) {
    if ($Path -ceq $script:mismatch) { throw 'Different installed bytes' }
    Check ($script:mockFiles.ContainsKey($Path) -and $Hash -ceq $hash -and (Test-SessionReleaseAcl $script:mockFiles[$Path] $Acl))
}
function Read-SessionReleasePin($Source,$Hash) {
    Check ($Source -ceq $pin.Source -and $Hash -ceq $hash)
    return ,([byte[]]@(97,98,99))
}
function New-ReaderFile($Path,$Acl,$Bytes) {
    Check (!$script:mockFiles.ContainsKey($Path) -and (Test-SessionReleaseHash $Bytes $hash))
    $script:mockFiles[$Path] = $Acl
    $script:created += $Path
}

Refuse { Install-PermitRelease @($taskIds[0],$taskIds[0],$taskIds[2]) $desktop $manifest } 'Unexpected permit identities'
Refuse { Install-PermitRelease $taskIds $desktop @{} } 'Unexpected permit manifest'
$wrong = $manifest.Clone()
$wrong.Remove('pc-send-checked.mjs')
$wrong['release1\pc-send-checked.mjs'] = $pin
Refuse { Install-PermitRelease $taskIds $desktop $wrong } 'Unexpected permit release destination'
Check ($script:created.Count -eq 0)

Install-PermitRelease $taskIds $desktop $manifest
$guard = "$TrialRoot\SwitchboardGuard.exe"
$sender = "$TrialRoot\SwitchboardSendV2.exe"
$scriptFile = "$TrialRoot\pc-send-checked.mjs"
Check (($script:created -join ',') -ceq (@($scriptFile,$sender,$guard) -join ','))
Check (Test-SessionReleaseAcl $script:mockFiles[$guard] (New-SessionReleaseAcl @($desktop,$taskIds[1],$taskIds[2])))
foreach ($file in $sender,$scriptFile) {
    Check (Test-SessionReleaseAcl $script:mockFiles[$file] (New-SessionReleaseAcl @($taskIds[1],$taskIds[2])))
}
Install-PermitRelease $taskIds $desktop $manifest
Check ($script:created.Count -eq 3)
$script:mismatch = $sender
$script:mockFiles.Remove($scriptFile)
Refuse { Install-PermitRelease $taskIds $desktop $manifest } 'Different installed bytes'
Check ($script:created.Count -eq 3 -and !$script:mockFiles.ContainsKey($scriptFile))

function New-ScheduledTaskAction($Execute,$Argument,$WorkingDirectory) {
    [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}
}
$jobs = @{}
foreach ($n in 1,2) {
    $jobs[$TrialNames[$n]] = [pscustomobject]@{
        TaskName=$TrialNames[$n];Description=$TrialTag;Triggers=$null;State='Disabled'
        Actions=@(Get-TrialExec $n $taskIds)
        Principal=@{UserId='S-1-5-19';ProcessTokenSidType='Unrestricted'}
    }
}
function Get-ScheduledTask {
    [CmdletBinding()] param($TaskPath,$TaskName)
    Check ($TaskPath -ceq '\')
    if ($TaskName) { $jobs[$TaskName] } else { $jobs.Values }
}
function Set-ScheduledTask($TaskPath,$TaskName,$Action) {
    Check ($TaskPath -ceq '\' -and $jobs[$TaskName].State -ceq 'Disabled')
    $jobs[$TaskName].Actions = @($Action)
}
$script:runs = @()
$script:failureOn = ''
function Get-ScheduledTaskInfo {
    $status = if ($script:failureOn -and $script:runs[-1] -ceq $script:failureOn) { 68 } else { 0 }
    [pscustomobject]@{LastRunTime=$script:runs.Count;LastTaskResult=$status}
}
function Enable-ScheduledTask($InputObject) { $InputObject.State = 'Ready' }
function Disable-ScheduledTask($InputObject) { $InputObject.State = 'Disabled' }
function Start-ScheduledTask($InputObject) {
    $index = [Array]::IndexOf($TrialNames,$InputObject.TaskName)
    Check ($index -in 1,2 -and $InputObject.State -ceq 'Ready' -and $InputObject.Actions[0].Execute -ceq $guard -and
        $InputObject.Actions[0].Arguments -ceq ("$index " + ($taskIds -join ',')))
    $script:runs += $InputObject.TaskName
}
function Assert-OwnerStopClear {}
function Start-Sleep($Milliseconds) {}

$script:mismatch = $guard
Refuse { Test-PermitTasks $taskIds $desktop $hash } 'Different installed bytes'
Check ($script:runs.Count -eq 0)
$script:mismatch = ''
Test-PermitTasks $taskIds $desktop $hash
Check (($script:runs -join ',') -ceq ($TrialNames[1..2] -join ','))
$script:runs = @()
$script:failureOn = $TrialNames[1]
Refuse { Test-PermitTasks $taskIds $desktop $hash } 'Proof status 68'
Check (($script:runs -join ',') -ceq $TrialNames[1])
foreach ($n in 1,2) {
    $job = $jobs[$TrialNames[$n]]
    Check ($job.State -ceq 'Disabled' -and (Test-CurrentAction $job $n $taskIds))
}
'PASS synthetic permit release pins, ACLs, reader proof and rollback'
