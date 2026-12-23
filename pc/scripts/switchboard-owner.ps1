# Stage from a locked, independently reviewed source. Only Josh runs -Action Setup in an interactive console.
[CmdletBinding()]
param([ValidateSet('Preview','Stage','Setup')][string]$Action='Preview')
$ErrorActionPreference = 'Stop'
function Assert-ReaderProof($Results,[DateTime]$Installed,[DateTime]$Now) {
    if ($Results.Count -notin 3, 10) { throw 'Missing evidence' }
    foreach ($r in $Results) {
        if ($null -eq $r.LastTaskResult -or $r.LastTaskResult -ne 0 -or !$r.LastRunTime -or
            $r.LastRunTime.ToUniversalTime() -le $Installed -or $r.LastRunTime.ToUniversalTime() -gt $Now) {
            throw 'Reader isolation has not passed on this version'
        }
    }
}
function Assert-OwnerStopClear {
    # Current guard bytes must match the locked, admin-owned copies. No elevated user-profile code.
    foreach ($guard in 'protect-ward-flow.mjs','hardstops.mjs','save-before-delete.mjs') {
        if ((Get-FileHash -LiteralPath "C:\Users\joshs\ai-rules\$guard").Hash -cne $pins[$guard]) {
            throw 'Changed stop dependency'
        }
    }
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $ProbeNode
    $psi.WorkingDirectory = $target
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables.Clear()
    foreach ($name in 'SystemRoot','WINDIR','LOCALAPPDATA','USERPROFILE','HERMES_AGENT_PAUSE_DIR','HERMES_ESTOP_PATH','ESTOP_EDGE_REQUIRED','HARDSTOPS_STRICT') {
        $val = [Environment]::GetEnvironmentVariable($name)
        if ($val) { $psi.EnvironmentVariables[$name] = $val }
    }
    $psi.Arguments = @'
--no-addons --input-type=module -e "import {estopStatus} from './protect-ward-flow.mjs'; import {checkAgentPause} from './hardstops.mjs'; const ids=['antigravity','antigravity-local','claude','claude-cli','codex','dot','grok','grok-bot','grokbot','hermes','hermes-cloud','hermes-local','openclaw','openclaw-cloud','openclaw-local']; if(estopStatus({isUnattended:true,actionClass:'send'}).blocked!==false || ids.some(agentId=>checkAgentPause({agentId}).blocked!==false))process.exit(10)"
'@
    $proc = [Diagnostics.Process]::Start($psi)
    try {
        if (!$proc.WaitForExit(15000) -or $proc.ExitCode -ne 0) { throw 'Stop or unavailable' }
    } finally { $proc.Dispose() }
}
function Get-OwnerComponentReader([string]$Name,[string]$DesktopSid) {
    # 1Password desktop verifies the signature of the connecting executable.
    # Its non-elevated token must be able to read that binary only.
    if ($Name -ceq 'op.exe') { return $DesktopSid }
    return 'S-1-5-18'
}
if ($MyInvocation.InvocationName -eq '.') { return }
if ($Action -eq 'Preview') { 'Preview only. No setup or credentials.'; return }
$root = 'C:\Program Files\SwitchboardTrial'
$target = "$root\owner-v3"
$cliDir = "$root\cli-v3"
$op = "$cliDir\op.exe"
$desktopSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($desktopSid -notmatch '^S-1-5-21-(\d+-){3}\d+$') { throw 'Interactive Windows user required' }
$pins = [ordered]@{
    'switchboard-isolation.ps1' = '4240943160D4833D86B6C359BDAEFA29376E28A659677C5F798ED87573F7BA6F'
    'switchboard-store.ps1' = '2C4930E6399FC9B17C1D287AE385D49B25E7A7C563B9D4B0B13AE7961F04B84A'
    'switchboard-provision.ps1' = 'B3E83D1588E844B2DF930508B01EDD4D2D05A10FFFC774CAE89C1A1743C79880'
    # Note (B1): live C:\Users\joshs\ai-rules\hardstops.mjs drifted in commit 7a061f33 (C789FC63...).
    # Pinned to ai-rules 7a061f33, approved by the owner on 23 Dec 2026 (scratch-notes carve-out from PR 820).
    'hardstops.mjs' = 'C789FC63E58C67A9E7FE04726A16A040474D15673863B2FF9DB4F2701B300C7B'
    'protect-ward-flow.mjs' = 'E0DCF624D05A44F038D882B525D83D1A31F6A588BFCFB74EF2BEA68B8EF71BDA'
    'save-before-delete.mjs' = 'B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'
    'op.exe' = '09626037AF4AAA71703185447E111DC69761AA863E52EAAFC3E0B6238F9FD1F0'
}
if (![Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator session required' }
if ($Action -eq 'Setup' -and ($PSScriptRoot -ine $target -or ![Environment]::UserInteractive -or
    [Console]::IsInputRedirected -or [Console]::IsOutputRedirected)) { throw 'Use the staged owner console' }

# Load only pinned, locked dependencies. A changed working copy cannot run as administrator.
$handles = @()
try {
    foreach ($name in $pins.Keys) {
        if ($name -notlike '*.ps1') { continue }
        $path = "$PSScriptRoot\$name"
        $handles += [IO.File]::Open($path,'Open','Read','Read')
        if ((Get-FileHash -LiteralPath $path).Hash -cne $pins[$name]) { throw 'Unreviewed dependency' }
        . $path
    }
    $ids = @(Get-TrialSids)
    Assert-ReaderStore $ids
    $proof = @(foreach ($name in $TrialNames) { Get-ScheduledTaskInfo -TaskPath '\' -TaskName $name })
    Assert-ReaderProof $proof (Get-Item -LiteralPath $ProbePath).CreationTimeUtc ([DateTime]::UtcNow)

    # An owner-only folder excludes task accounts and other non-elevated desktop processes.
    if ($Action -eq 'Stage') {
        if ((Test-Path -LiteralPath $target) -or (Test-Path -LiteralPath $cliDir)) { throw 'Owner files already staged. No replacement.' }
        $null = [IO.Directory]::CreateDirectory($target,(New-TrialAcl 'S-1-5-18' -Directory))
        $null = [IO.Directory]::CreateDirectory($cliDir,(New-TrialAcl $desktopSid -Directory))
    }
    Assert-TrialPath $target
    Assert-TrialPath $cliDir
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $cliDir) $desktopSid -Directory)) { throw 'CLI directory ACL' }
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $target) 'S-1-5-18' -Directory)) { throw 'Owner directory ACL' }
    $pins['switchboard-owner.ps1'] = (Get-FileHash -LiteralPath $PSCommandPath).Hash
    foreach ($name in $pins.Keys) {
        $dest = if ($name -ceq 'op.exe') { $op } else { "$target\$name" }
        $componentReader = Get-OwnerComponentReader $name $desktopSid
        if ($Action -eq 'Stage') {
            $src = if ($name -eq 'op.exe') {
                'C:\Users\joshs\AppData\Local\Microsoft\WinGet\Packages\AgileBits.1Password.CLI_Microsoft.Winget.Source_8wekyb3d8bbwe\op.exe'
            } elseif ($name -like '*.mjs') { "C:\Users\joshs\ai-rules\$name" }
            else { "$PSScriptRoot\$name" }
            Assert-TrialPath $src
            $handle = [IO.File]::Open($src,'Open','Read','Read')
            try {
                if ((Get-FileHash -LiteralPath $src).Hash -cne $pins[$name]) { throw 'Source changed' }
                New-ReaderFile $dest (New-TrialAcl $componentReader) ([IO.File]::ReadAllBytes($src))
            } finally { $handle.Dispose() }
        }
        Assert-TrialPath $dest
        if ((Get-FileHash -LiteralPath $dest).Hash -cne $pins[$name] -or
            !(Test-TrialAcl (Get-Acl -LiteralPath $dest) $componentReader)) { throw 'Untrusted owner component' }
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $op
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notlike 'CN=Agilebits,*') {
        throw 'Unverified 1Password CLI'
    }
    Assert-OwnerStopClear
    if ($Action -eq 'Stage') {
        foreach ($i in 0..($ids.Count - 1)) {
            $p = "$target\creation-$i.marker"
            New-ReaderFile $p (New-TrialAcl $ids[$i]) ([byte[]]@(1))
            if (!(Test-TrialAcl (Get-Acl -LiteralPath $p) $ids[$i])) { throw 'File creation ACL' }
        }
        "Owner setup staged. $($ids.Count) atomic ACL checks passed. No 1Password call."
        return
    }
    Set-Location -LiteralPath $target
    [Environment]::CurrentDirectory = $target
    Invoke-TrialProvision -OpPath $op -Ids $ids
    "All $($ids.Count) readers verified. The test exchange remains off."
} finally {
    foreach ($handle in $handles) { $handle.Dispose() }
}
