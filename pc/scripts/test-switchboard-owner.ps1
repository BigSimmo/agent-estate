$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\switchboard-owner.ps1"
$now = [DateTime]::UtcNow
$ok = @{LastTaskResult=0; LastRunTime=$now.AddMinutes(-1)}
function Assert-Rejected([scriptblock]$Action) {
    try { & $Action } catch { return }
    throw 'Expected refusal'
}
Assert-ReaderProof @($ok,$ok,$ok) $now.AddMinutes(-5) $now
foreach ($bad in @(
    @{LastTaskResult=43;LastRunTime=$now},
    @{LastTaskResult=0;LastRunTime=$now.AddHours(-2)},
    @{LastTaskResult=0;LastRunTime=$now.AddHours(2)},
    @{LastRunTime=$now}
)) { Assert-Rejected { Assert-ReaderProof @($ok,$ok,$bad) $now.AddMinutes(-5) $now } }
Assert-Rejected { Assert-ReaderProof @($ok,$ok) $now.AddMinutes(-5) $now }
'PASS: three successful current reader checks required, reject missing, stale, failed or future results.'
foreach ($file in 'switchboard-owner.cmd','switchboard-finish.cmd') {
    $launch = Get-Content -LiteralPath "$PSScriptRoot\$file" | Where-Object { $_ -like '* -Command *Start-Process*' }
    if (!$launch -or !$launch.Contains((Get-FileHash "$PSScriptRoot\switchboard-owner.ps1").Hash) -or
        !$launch.Contains('\owner-v3\switchboard-owner.ps1') -or $launch -match 'owner-v[12]') {throw 'Stale launcher'}
    $outer = ($launch -split ' -Command "',2)[1].TrimEnd('"')
    $null = [scriptblock]::Create($outer)
    $inner = ($outer -split "-ArgumentList '-NoLogo -NoProfile -Command ",2)[1] -split "'; if \(!",2
    $null = [scriptblock]::Create($inner[0].Replace("''","'"))
}
if (!(Get-Content -LiteralPath "$PSScriptRoot\switchboard-owner.ps1" -Raw).Contains((Get-FileHash "$PSScriptRoot\switchboard-provision.ps1").Hash)) {throw 'Stale provisioning digest'}
'PASS: both owner launchers pin the reviewed owner and provisioner and parse in PowerShell.'
. "$PSScriptRoot\switchboard-isolation.ps1"
$desktop = 'S-1-5-21-1-2-3-1001'
foreach ($component in 'op.exe','op.exe.bak','switchboard-owner.ps1','hardstops.mjs','reader-0.bin','') {
    $reader = Get-OwnerComponentReader $component $desktop
    $acl = New-TrialAcl $reader
    $rules = @($acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -ceq $desktop })
    if ($component -ceq 'op.exe') {
        if ($rules.Count -ne 1 -or $rules[0].AccessControlType -ne 'Allow' -or
            $rules[0].FileSystemRights -ne ([Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [Security.AccessControl.FileSystemRights]::Synchronize)) {throw 'Unexpected desktop CLI rights'}
    } elseif ($rules.Count -ne 0 -or $reader -cne 'S-1-5-18') {throw 'Unintended desktop grant'}
}
'PASS: desktop read and execute for signed CLI only, no desktop grants for protected components.'
