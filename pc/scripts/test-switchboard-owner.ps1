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
        !$launch.Contains('\owner-v2\switchboard-owner.ps1') -or $launch.Contains('owner-v1')) {throw 'Stale launcher'}
    $outer = ($launch -split ' -Command "',2)[1].TrimEnd('"')
    $null = [scriptblock]::Create($outer)
    $inner = ($outer -split "-ArgumentList '-NoLogo -NoProfile -Command ",2)[1] -split "'; if \(!",2
    $null = [scriptblock]::Create($inner[0].Replace("''","'"))
}
if (!(Get-Content -LiteralPath "$PSScriptRoot\switchboard-owner.ps1" -Raw).Contains((Get-FileHash "$PSScriptRoot\switchboard-provision.ps1").Hash)) {throw 'Stale provisioning digest'}
'PASS: both owner launchers pin the reviewed owner and provisioner and parse in PowerShell.'
