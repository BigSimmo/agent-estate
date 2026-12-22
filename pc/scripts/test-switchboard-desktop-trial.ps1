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
'PASS trial slot mapping, protected reuse and once-only desktop launch gate'
