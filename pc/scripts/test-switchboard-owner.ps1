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
