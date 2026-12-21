# Stage from a locked, independently reviewed source. Only Josh runs -Action Setup in an interactive console.
[CmdletBinding()]
param([ValidateSet('Preview','Stage','Setup')][string]$Action='Preview')
$ErrorActionPreference = 'Stop'
function Assert-ReaderProof($Results,[DateTime]$Installed,[DateTime]$Now) {
    if ($Results.Count -ne 3) { throw 'Missing evidence' }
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
--no-addons --input-type=module -e "import {estopStatus} from './protect-ward-flow.mjs'; import {checkAgentPause} from './hardstops.mjs'; if(estopStatus({isUnattended:true,actionClass:'send'}).blocked!==false || ['codex','hermes','hermes-local','openclaw','openclaw-cloud'].some(agentId=>checkAgentPause({agentId}).blocked!==false))process.exit(10)"
'@
    $proc = [Diagnostics.Process]::Start($psi)
    try {
        if (!$proc.WaitForExit(15000) -or $proc.ExitCode -ne 0) { throw 'Stop or unavailable' }
    } finally { $proc.Dispose() }
}
if ($MyInvocation.InvocationName -eq '.') { return }
if ($Action -eq 'Preview') { 'Preview only. No setup or credentials.'; return }
$root = 'C:\Program Files\SwitchboardTrial'
$target = "$root\owner-v1"
$op = "$target\op.exe"
$pins = [ordered]@{
    'switchboard-isolation.ps1' = '4A1501B86E9E969F59E1D1CE3740467D4FC3205238440BCAF2619544DE0E8FD1'
    'switchboard-store.ps1' = '3278FABF317C90D6D1786B64124A34140713730800293F60BCF78B2975243A05'
    'switchboard-provision.ps1' = '88691B9A0FB4474127470636C196FC2867BB58CFD0A78C883308FAA680B6216E'
    'hardstops.mjs' = 'AEB8B75F4FE1390D433DCB44CE6FE583F13977899EE29EC5C8A7A70DC7D73C1C'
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
        if (Test-Path -LiteralPath $target) { throw 'Owner files already staged. No replacement.' }
        $null = [IO.Directory]::CreateDirectory($target,(New-TrialAcl 'S-1-5-18' -Directory))
    }
    Assert-TrialPath $target
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $target) 'S-1-5-18' -Directory)) { throw 'Owner directory ACL' }
    $pins['switchboard-owner.ps1'] = (Get-FileHash -LiteralPath $PSCommandPath).Hash
    foreach ($name in $pins.Keys) {
        $dest = "$target\$name"
        if ($Action -eq 'Stage') {
            $src = if ($name -eq 'op.exe') {
                'C:\Users\joshs\AppData\Local\Microsoft\WinGet\Packages\AgileBits.1Password.CLI_Microsoft.Winget.Source_8wekyb3d8bbwe\op.exe'
            } elseif ($name -like '*.mjs') { "C:\Users\joshs\ai-rules\$name" }
            else { "$PSScriptRoot\$name" }
            Assert-TrialPath $src
            $handle = [IO.File]::Open($src,'Open','Read','Read')
            try {
                if ((Get-FileHash -LiteralPath $src).Hash -cne $pins[$name]) { throw 'Source changed' }
                New-ReaderFile $dest (New-TrialAcl 'S-1-5-18') ([IO.File]::ReadAllBytes($src))
            } finally { $handle.Dispose() }
        }
        Assert-TrialPath $dest
        if ((Get-FileHash -LiteralPath $dest).Hash -cne $pins[$name] -or
            !(Test-TrialAcl (Get-Acl -LiteralPath $dest) 'S-1-5-18')) { throw 'Untrusted owner component' }
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $op
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notlike 'CN=Agilebits,*') {
        throw 'Unverified 1Password CLI'
    }
    Assert-OwnerStopClear
    if ($Action -eq 'Stage') {
        foreach ($i in 0..2) {
            $p = "$target\creation-$i.marker"
            New-ReaderFile $p (New-TrialAcl $ids[$i]) ([byte[]]@(1))
            if (!(Test-TrialAcl (Get-Acl -LiteralPath $p) $ids[$i])) { throw 'File creation ACL' }
        }
        'Owner setup staged. Three atomic ACL checks passed. No 1Password call.'
        return
    }
    Set-Location -LiteralPath $target
    [Environment]::CurrentDirectory = $target
    Invoke-TrialProvision -OpPath $op -Ids $ids
    'All three readers verified. The test exchange remains off.'
} finally {
    foreach ($handle in $handles) { $handle.Dispose() }
}
