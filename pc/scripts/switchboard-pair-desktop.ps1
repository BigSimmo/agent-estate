# Normal (NOT administrator) half of: switchboard-checks.ps1 -CheckAction Pair -PairStartMs <same number>
# Mirrors the normal-window half of TrialStart, which the reviewed scripts have for TrialStart only.
param([Parameter(Mandatory)][long]$PairStartMs)
$ErrorActionPreference='Stop'
if ($PairStartMs -le 0 -or $PairStartMs % 1000) { throw 'Use the same whole-second start as the administrator window' }
$scripts='D:\Worktrees\switchboard-host-7d630568\pc\scripts'
$pins=[ordered]@{
    'switchboard-isolation.ps1'='4240943160D4833D86B6C359BDAEFA29376E28A659677C5F798ED87573F7BA6F'
    'switchboard-release.ps1'='3A9028B03D48947C7EB7600B4DF644389FF6E2AC7545194A6C2AE60724A10B86'
    'switchboard-desktop-trial.ps1'='D0FEEEF3C88B25AE8D049A03C76E7CBF93EFBC0847BF02678C631D0478F086FC'
}
$held=@()
try {
    foreach ($name in $pins.Keys) {
        $file=Join-Path $scripts $name
        $held+=[IO.File]::Open($file,'Open','Read','Read')
        if ((Get-FileHash -LiteralPath $file).Hash -cne $pins[$name]) { throw "Unexpected version of $name" }
        . $file
    }
} finally { foreach ($holder in $held) { $holder.Dispose() } }
# The desktop waits only 100 seconds for the relay, which starts at the pair start.
$launch=[DateTimeOffset]::FromUnixTimeMilliseconds($PairStartMs).AddSeconds(-45)
if ([DateTimeOffset]::UtcNow -gt $launch) { throw 'Too late. Nothing was started. Choose a new start for both windows.' }
"Waiting until $($launch.ToLocalTime().ToString('HH:mm:ss')). Keep this window open."
while ([DateTimeOffset]::UtcNow -lt $launch) { Start-Sleep -Milliseconds 500 }
"Desktop exit code: $(Invoke-TrialDesktop)"
