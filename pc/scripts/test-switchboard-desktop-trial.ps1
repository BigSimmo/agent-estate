# All file and task-state operations are mocked. The desktop process is never launched.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\switchboard-isolation.ps1"
. "$PSScriptRoot\switchboard-checks.ps1"
. "$PSScriptRoot\switchboard-desktop-trial.ps1"

$root = 'C:\Program Files\SwitchboardTrial'
$testIds = @('S-1-5-87-1-2-3-4-5','S-1-5-87-1-2-3-4-6','S-1-5-87-1-2-3-4-7')
$slots = @{}
function Get-TrialSids { $testIds }
function Assert-ReaderAdmin {}
function Assert-TrialPath([string]$Path) {}
function Test-Path([string]$LiteralPath) { $slots.ContainsKey($LiteralPath) }
function Get-Acl([string]$LiteralPath) {
    if ($LiteralPath -ceq $root) { return (New-TrialAcl 'S-1-5-19' -Directory) }
    return $slots[$LiteralPath].Acl
}
function Get-Item([switch]$Force,[string]$LiteralPath) { $slots[$LiteralPath] }
function New-ReaderFile([string]$Path,$Acl,[byte[]]$Bytes) {
    if ($slots.ContainsKey($Path) -or $Bytes.Length -ne 0) { throw 'Unsafe synthetic creation' }
    $slots.Add($Path,@{Acl=$Acl; Length=0; PSIsContainer=$false})
}
function Assert-SlotRefused([scriptblock]$Action,[string]$Message) {
    try { & $Action } catch { if ($_.Exception.Message -ceq $Message) { return }; throw }
    throw 'Expected synthetic refusal'
}

Prepare-TrialSlots $testIds
if ($slots.Count -ne 50) { throw 'Expected 50 files' }
foreach ($slot in 0..49) {
    $ownerIndex = if ($slot % 2 -eq 0) { 2 } else { 1 }
    Assert-EmptyTrialSlot "$root\slot-$slot.json" (Get-CheckAcl $testIds[$ownerIndex])
}
Prepare-TrialSlots $testIds
$slots.Remove("$root\slot-0.json")
$slots["$root\slot-49.json"].Length=1
Assert-SlotRefused { Prepare-TrialSlots $testIds } 'Trial slot must be an empty file'
if ($slots.ContainsKey("$root\slot-0.json")) { throw 'Created a slot before reconciling the whole set' }
$slots["$root\slot-49.json"].Length=0
$slots["$root\slot-49.json"].Acl=Get-CheckAcl $testIds[2]
Assert-SlotRefused { Prepare-TrialSlots $testIds } 'Unexpected check ACL'
Assert-SlotRefused { Prepare-TrialSlots @($testIds[0],$testIds[2],$testIds[1]) } 'Unexpected trial identities'
$script:TrialDesktopLaunchAttempted = $true
Assert-SlotRefused { Start-TrialDesktop } 'Trial desktop launch already attempted'
Assert-SlotRefused { Invoke-TrialDesktop } 'Trial desktop launch already attempted'

function New-MockTrialProcess([switch]$Exited,[switch]$KillFails,[switch]$WaitFails) {
    $process = [pscustomobject]@{
        HasExited=[bool]$Exited; ExitCode=78; Killed=$false; Disposed=$false; Grace=$false; GraceExit=$false
        KillFails=[bool]$KillFails; WaitFails=[bool]$WaitFails; Verified=$false
    }
    $process | Add-Member -MemberType ScriptMethod -Name Kill -Value {
        $this.Killed=$true
        if ($this.KillFails) { throw 'Synthetic kill failed' }
        $this.HasExited=$true
    }
    $process | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value {
        param($Timeout)
        if ($Timeout -eq 30000) { $this.Grace=$true; $this.HasExited=$this.GraceExit }
        elseif ($Timeout -eq 6000) { $this.Verified=$true }
        elseif ($this.WaitFails) { throw 'Synthetic supervisory wait failed' }
        $this.HasExited
    }
    $process | Add-Member -MemberType ScriptMethod -Name Dispose -Value { $this.Disposed=$true }
    $process
}

$session = New-MockTrialProcess -Exited
$guard = New-MockTrialProcess
if ((Wait-TrialDesktopPair $session $guard ([Diagnostics.Stopwatch]::StartNew())) -ne 78) { throw 'Expected desktop exit status' }
if ($session.Killed -or !$session.Disposed -or !$guard.Killed -or !$guard.Verified -or !$guard.Disposed) {
    throw 'Expected cleanup after normal desktop exit'
}

$session = New-MockTrialProcess
$guard = New-MockTrialProcess -Exited
Assert-SlotRefused { Wait-TrialDesktopPair $session $guard ([Diagnostics.Stopwatch]::StartNew()) } 'Forced desktop stop. Remote cancellation unconfirmed. Do not retry.'
if (!$session.Grace) { throw 'No bounded wait before force' }
if (!$session.Killed -or !$session.Verified -or !$session.Disposed -or $guard.Killed -or !$guard.Disposed) {
    throw 'Expected desktop shutdown when the guard exits first'
}

$session = New-MockTrialProcess
$session.GraceExit=$true
$guard = New-MockTrialProcess -Exited
Assert-SlotRefused { Wait-TrialDesktopPair $session $guard ([Diagnostics.Stopwatch]::StartNew()) } 'Trial guard exited before desktop shutdown'
if (!$session.Grace -or $session.Killed -or !$session.Disposed) { throw 'Expected graceful disconnect' }

$session = New-MockTrialProcess -KillFails -WaitFails
$guard = New-MockTrialProcess
Assert-SlotRefused { Wait-TrialDesktopPair $session $guard ([Diagnostics.Stopwatch]::StartNew()) } 'Trial cleanup failed: desktop'
if (!$session.Killed -or !$session.Verified -or !$session.Disposed -or !$guard.Killed -or !$guard.Verified -or !$guard.Disposed) {
    throw 'Expected verification of both processes despite desktop cleanup failure'
}

$session = New-MockTrialProcess -WaitFails
$guard = New-MockTrialProcess -KillFails
Assert-SlotRefused { Wait-TrialDesktopPair $session $guard ([Diagnostics.Stopwatch]::StartNew()) } 'Trial cleanup failed: guard'
if (!$session.Killed -or !$session.Verified -or !$session.Disposed -or !$guard.Killed -or !$guard.Verified -or !$guard.Disposed) {
    throw 'Expected verification of both processes despite guard cleanup failure'
}
'PASS trial slot mapping, protected reuse and desktop supervision policy'
