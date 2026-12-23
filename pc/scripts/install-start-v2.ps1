# Hardened installer (normal window half) addressing reviewer findings F1-F5.
# Raises one Windows prompt, and runs SwitchboardGuard beside Permit.
# Does NOT run Pair, TrialStart, or install automatically — operator invokes manually after review.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$false)][string]$ElevatedScript = (Join-Path $PSScriptRoot 'install-elevated-v2.ps1'),
    [Parameter(Mandatory=$false)][string]$ElevatedHash = '',
    [Parameter(Mandatory=$false)][string]$ChecksHash = '',
    [Parameter(Mandatory=$false)][string]$IsolationHash = '',
    [Parameter(Mandatory=$false)][string]$GuardPin = ''
)
$ErrorActionPreference = 'Stop'

# F4: Fail fast if accidentally run elevated.
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run install-start-v2.ps1 in a normal (non-elevated) Windows PowerShell window.'
}

function Assert-NoReparse([string]$Path) {
    $item = Get-Item -Force -LiteralPath $Path -ErrorAction Stop
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Refusing reparse point: $Path"
    }
}

function Assert-NoReparseTree([string]$Path) {
    $current = [IO.Path]::GetFullPath($Path)
    while ($current) {
        Assert-NoReparse $current
        $parent = [IO.Path]::GetDirectoryName($current)
        if (!$parent -or $parent -ceq $current) { break }
        $current = $parent
    }
}

function Assert-CanonicalPath([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path) -or
        $Path -cnotmatch '\A[A-Za-z]:\\[^/:""<>|?*\x00-\x1f]+\z' -or
        $Path.EndsWith('\', [StringComparison]::Ordinal) -or
        [IO.Path]::GetFullPath($Path) -cne $Path) {
        throw "Invalid path: $Path"
    }
}

function Assert-PinnedHash([string]$Path, [string]$Expected, [string]$Label) {
    if ([string]::IsNullOrWhiteSpace($Expected) -or $Expected -cnotmatch '\A[0-9A-F]{64}\z') {
        throw "Missing or invalid pinned SHA-256 for $Label"
    }
    Assert-CanonicalPath $Path
    Assert-NoReparse $Path
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash
    if ($actual -cne $Expected) {
        throw "Hash mismatch for $Label"
    }
}

# F2: Validate all paths and reject reparse points up front.
$proof = 'C:\Program Files\SwitchboardTrial\SwitchboardGuard.exe'
$nodeExe = 'C:\Program Files\nodejs\node.exe'
$nodePin = '3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237'
$isolationScript = Join-Path $PSScriptRoot 'switchboard-isolation.ps1'
$logDir = $PSScriptRoot
$log = Join-Path $logDir ("install-{0}.txt" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
foreach ($p in @('C:\Program Files\SwitchboardTrial', $logDir, $ElevatedScript, $isolationScript)) {
    Assert-NoReparseTree $p
}
Assert-CanonicalPath $ElevatedScript
Assert-CanonicalPath $log
Assert-PinnedHash $ElevatedScript $ElevatedHash 'install-elevated-v2.ps1'
Assert-PinnedHash $isolationScript $IsolationHash 'switchboard-isolation.ps1'
Assert-PinnedHash $nodeExe $nodePin 'node.exe'
if ([string]::IsNullOrWhiteSpace($GuardPin) -or $GuardPin -cnotmatch '\A[0-9A-F]{64}\z') {
    throw 'Missing or invalid pinned SHA-256 for SwitchboardGuard.exe'
}
if ([string]::IsNullOrWhiteSpace($ChecksHash) -or $ChecksHash -cnotmatch '\A[0-9A-F]{64}\z') {
    throw 'Missing or invalid pinned SHA-256 for switchboard-checks.ps1'
}

# F4: Include SwitchboardSend and SwitchboardSendV2 in pre-flight busy check.
if (Get-Process -Name consent, SwitchboardDesktop, SwitchboardSession, SwitchboardGuard, SwitchboardSend, SwitchboardSendV2 -ErrorAction SilentlyContinue) {
    throw 'Existing prompt or Switchboard operation is active'
}

# F4/P2-4: Advisory pre-UAC check across ALL 9 canonical agents + aliases.
# Scrubs NODE_OPTIONS and uses pinned node.exe; the elevated switchboard-checks.ps1
# enforces the authoritative pinned guard modules under owner-v3.
$aiRules = 'C:\Users\joshs\ai-rules'
Assert-NoReparseTree $aiRules
$savedNodeOpts = $env:NODE_OPTIONS
try {
    $env:NODE_OPTIONS = $null
    Push-Location -LiteralPath $aiRules
    $stopCheck = "import {estopStatus} from './protect-ward-flow.mjs';import {checkAgentPause} from './hardstops.mjs';const ids=['antigravity','antigravity-local','claude','claude-cli','codex','dot','grok','grok-bot','grokbot','hermes','hermes-cloud','hermes-local','openclaw','openclaw-cloud','openclaw-local'];if(estopStatus({isUnattended:true,actionClass:'send'}).blocked!==false||ids.some(agentId=>checkAgentPause({agentId}).blocked!==false))process.exit(1)"
    & $nodeExe --no-addons --input-type=module -e $stopCheck
    if ($LASTEXITCODE -ne 0) { throw 'Stop state not clear' }
} finally {
    Pop-Location
    $env:NODE_OPTIONS = $savedNodeOpts
}

# F4: Hold isolation script open while dot-sourcing after hash verification.
$isoLock = [IO.File]::Open($isolationScript, 'Open', 'Read', 'Read')
try {
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $isolationScript).Hash -cne $IsolationHash) {
        throw 'Isolation script changed'
    }
    . $isolationScript
} finally {
    $isoLock.Dispose()
}
$ids = @(Get-TrialSids)

# F1: Open log with FileShare.ReadWrite so elevated writer never hits ERROR_SHARING_VIOLATION.
function Test-Log([string]$Text) {
    $stream = $null
    try {
        if (!(Test-Path -LiteralPath $log)) { return $false }
        Assert-NoReparse $log
        $stream = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
        $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::ASCII)
        try { return $reader.ReadToEnd().Contains($Text) }
        finally { $reader.Dispose() }
    } catch {
        return $false
    } finally {
        if ($stream) { $stream.Dispose() }
    }
}

# F3: Use -EncodedCommand (UTF-16LE Base64) instead of flat string interpolation into -Command.
$sq = { param([string]$s) "'" + $s.Replace("'", "''") + "'" }
$innerSource = @"
`$ErrorActionPreference = 'Stop'
`$f = $(& $sq $ElevatedScript)
`$l = `$null
try {
    `$item = Get-Item -Force -LiteralPath `$f -ErrorAction Stop
    if (`$item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 33 }
    `$l = [IO.File]::Open(`$f, 'Open', 'Read', 'Read')
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath `$f).Hash -cne $(& $sq $ElevatedHash)) { exit 34 }
    & `$f -Log $(& $sq $log) -ChecksHash $(& $sq $ChecksHash)
    exit `$LASTEXITCODE
} catch {
    exit 35
} finally {
    if (`$l) { `$l.Dispose() }
}
"@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($innerSource))
$admin = Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
    -WorkingDirectory 'C:\Windows\System32' -Verb RunAs -WindowStyle Hidden -PassThru `
    -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', $encoded)

$desktop = $null
$guardExitedEarly = $false
$until = [DateTime]::UtcNow.AddMinutes(12)
try {
    while (!$admin.HasExited -and [DateTime]::UtcNow -lt $until) {
        Start-Sleep -Milliseconds 120
        if (Test-Log 'PERMIT EXIT') { break }
        # F5: Detect premature Guard exit while waiting.
        if ($desktop) {
            if ($desktop.HasExited) { $guardExitedEarly = $true; break }
            continue
        }
        # Never open the installed Guard before backup completes: an open handle blocks Move-Item.
        if (!(Test-Log 'BACKED UP')) { continue }
        $held = $null
        try {
            Assert-NoReparseTree $proof
            Assert-NoReparseTree 'C:\Program Files\SwitchboardTrial\release1'
            $held = [IO.File]::Open($proof, 'Open', 'Read', 'Read')
        } catch { continue }
        try {
            if ((Get-FileHash -Algorithm SHA256 -LiteralPath $proof).Hash -ceq $GuardPin) {
                $desktop = Start-Process -FilePath $proof -ArgumentList ('desktop ' + ($ids -join ',')) `
                    -WindowStyle Hidden -WorkingDirectory 'C:\Program Files\SwitchboardTrial\release1' -PassThru
            }
        } finally {
            $held.Dispose()
        }
    }
} finally {
    # F5: Handle race where Guard exits right before Kill().
    if ($desktop) {
        try {
            if (!$desktop.HasExited) {
                try { $desktop.Kill() }
                catch [InvalidOperationException] { if (!$desktop.HasExited) { throw } }
                $null = $desktop.WaitForExit(5000)
            }
        } finally {
            $desktop.Dispose()
        }
    }
}
if ($guardExitedEarly) { Write-Warning 'SwitchboardGuard exited before Permit finished.' }
# P2-4: Allow enough time for Permit + rollback to complete even after early Guard exit.
if (!$admin.WaitForExit(360000)) { throw 'Administrator step still active' }
"Administrator step exit $($admin.ExitCode)"
try {
    if (Test-Path -LiteralPath $log) {
        Assert-NoReparse $log
        $fs = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
        try {
            $sr = [IO.StreamReader]::new($fs, [Text.Encoding]::ASCII)
            try { $sr.ReadToEnd() } finally { $sr.Dispose() }
        } finally { $fs.Dispose() }
    }
} catch {
    "Log is busy or unreadable. Path: $log"
}
exit $admin.ExitCode
