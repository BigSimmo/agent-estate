# Hardened installer (elevated half) addressing reviewer findings F1-F5.
# Back up, install through Permit, read key creation dates (never key contents). No Pair or TrialStart.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Log,
    [Parameter(Mandatory=$true)][string]$ChecksHash
)
$ErrorActionPreference = 'Stop'

if ($MyInvocation.InvocationName -eq '.') { return }

# F4: Fail fast if not elevated.
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Administrator session required'
}

function Assert-NoReparse([string]$Path) {
    $item = Get-Item -Force -LiteralPath $Path -ErrorAction Stop
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Refusing reparse point: $Path"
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

function Assert-NoReparseTree([string]$Path) {
    $current = [IO.Path]::GetFullPath($Path)
    while ($current) {
        Assert-NoReparse $current
        $parent = [IO.Path]::GetDirectoryName($current)
        if (!$parent -or $parent -ceq $current) { break }
        $current = $parent
    }
}

# P2-3(a): Restrict -Log to $PSScriptRoot, walk all ancestors for reparse points, and open ONCE with CreateNew/Read share.
Assert-CanonicalPath $Log
$logParent = Split-Path -Parent $Log
$logName = Split-Path -Leaf $Log
if ($logParent -cne $PSScriptRoot -or $logName -cnotmatch '\Ainstall-\d{8}-\d{6}\.txt\z') {
    throw 'Invalid log path or filename'
}
Assert-NoReparseTree $logParent
if (Test-Path -LiteralPath $Log) { throw 'Log file already exists' }
if ([string]::IsNullOrWhiteSpace($ChecksHash) -or $ChecksHash -cnotmatch '\A[0-9A-F]{64}\z') {
    throw 'Invalid ChecksHash'
}

$logStream = [IO.File]::Open($Log, 'CreateNew', 'Write', 'Read')
$script:said = $false

# F1/P2-3(a): Write to the single CreateNew handle; never throws so rollback can never be skipped.
function Say([string]$Text) {
    $script:said = $false
    $bytes = [Text.Encoding]::ASCII.GetBytes("$(Get-Date -Format s) $Text`r`n")
    try {
        $logStream.Write($bytes, 0, $bytes.Length)
        $logStream.Flush()
        $script:said = $true
    } catch {
        $script:said = $false
    }
}

# F5/P2-3(b): Protected Admin+SYSTEM directory ACL for backup/failed-new folders, verified after creation.
function New-AdminSystemDirectoryAcl {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
    foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($sid), 'FullControl',
            'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    return $acl
}

function Assert-AdminSystemDirectoryAcl([string]$Path, $Expected) {
    Assert-NoReparse $Path
    $actual = Get-Acl -LiteralPath $Path
    $expectedSddl = $Expected.GetSecurityDescriptorSddlForm('Owner,Access')
    $actualSddl = $actual.GetSecurityDescriptorSddlForm('Owner,Access').Replace('D:PAI(', 'D:P(')
    if ($actualSddl -cne $expectedSddl) { throw "Unexpected directory ACL on $Path" }
}

function New-ProtectedAdminDirectory([string]$Path) {
    if (Test-Path -LiteralPath $Path) { throw "Directory already exists: $Path" }
    $acl = New-AdminSystemDirectoryAcl
    $null = [IO.Directory]::CreateDirectory($Path, $acl)
    Assert-AdminSystemDirectoryAcl $Path $acl
}

# Same volume moves keep each item's own access rules. Undo a partial move before failing.
function Move-Items([string]$From, [string]$To, [string[]]$Names) {
    $moved = @()
    try {
        foreach ($name in $Names) {
            $src = Join-Path $From $name
            $dst = Join-Path $To $name
            if (!(Test-Path -LiteralPath $src)) { continue }
            Assert-NoReparse $src
            if (Test-Path -LiteralPath $dst) { throw "Destination exists: $name" }
            Move-Item -LiteralPath $src -Destination $dst
            $moved += $name
        }
    } catch {
        foreach ($name in $moved) {
            Move-Item -LiteralPath (Join-Path $To $name) -Destination (Join-Path $From $name)
        }
        throw
    }
    return $moved
}

$checks = Join-Path $PSScriptRoot 'switchboard-checks.ps1'
$items = 'SwitchboardSession.exe', 'SwitchboardSend.exe', 'SwitchboardGuard.exe', 'SwitchboardSendV2.exe', 'pc-send-checked.mjs', 'release1'
$root = 'C:\Program Files\SwitchboardTrial'
$allTasks = @(
    'Estate_Switchboard_Reader_Host',
    'Estate_Switchboard_Reader_Hermes',
    'Estate_Switchboard_Reader_OpenClaw',
    'Estate_Switchboard_Reader_Antigravity',
    'Estate_Switchboard_Reader_ClaudeCli',
    'Estate_Switchboard_Reader_Codex',
    'Estate_Switchboard_Reader_Dot',
    'Estate_Switchboard_Reader_GrokBot',
    'Estate_Switchboard_Reader_HermesCloud',
    'Estate_Switchboard_Reader_OpenClawLocal'
)

# F3: Strict Action validation and quoted -File argument array.
function Invoke-Checks([ValidateSet('Permit', 'RestorePermit')][string]$Action) {
    $quotedChecks = '"' + $checks.Replace('"', '\"') + '"'
    $p = Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
        -Wait -PassThru -WindowStyle Hidden `
        -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-File', $quotedChecks, '-CheckAction', $Action)
    return $p.ExitCode
}

$lock = $null
$backup = $null
$old = @()
$backedUp = $false
$permitSucceeded = $false

function Invoke-Rollback([int]$ExitCode, [switch]$EmitPermitExit) {
    if (!$backedUp) { return }
    if ($EmitPermitExit) { Say "PERMIT EXIT $ExitCode" }
    $restored = -1
    try { $restored = Invoke-Checks 'RestorePermit' } catch { Say 'RestorePermit did not start' }
    Say "RestorePermit exit $restored"
    if ($restored -ne 0) { throw "Files left as they are. Old files are in $backup" }
    # A running Guard uses release1 as its working folder, which blocks moving it back.
    foreach ($wait in 1..60) {
        if (!(Get-Process -Name SwitchboardGuard -ErrorAction SilentlyContinue)) { break }
        if (!$script:said) { Say "PERMIT EXIT $ExitCode" }
        Start-Sleep -Milliseconds 500
    }
    if (Get-Process -Name SwitchboardGuard -ErrorAction SilentlyContinue) {
        throw "Guard still running. Old files are in $backup"
    }
    $failed = Join-Path $backup 'failed-new'
    New-ProtectedAdminDirectory $failed
    $null = Move-Items $root $failed $items
    $null = Move-Items $backup $root $old
    Say 'Old version put back'
}

try {
    foreach ($p in @($root, $checks)) {
        Assert-NoReparseTree $p
    }
    Assert-CanonicalPath $checks
    $lock = [IO.File]::Open($checks, 'Open', 'Read', 'Read')
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $checks).Hash -cne $ChecksHash) {
        throw 'Checks script differs from the reviewed one'
    }

    # P2-3(c): Pre-move busy-process check in the elevated half too.
    if (Get-Process -Name SwitchboardDesktop, SwitchboardSession, SwitchboardGuard, SwitchboardSend, SwitchboardSendV2 -ErrorAction SilentlyContinue) {
        throw 'Existing Switchboard process is active. Stop it before installing.'
    }

    # F5: Require all 3 core tasks Disabled, and require any registered tasks 3..9 to be Disabled too.
    for ($i = 0; $i -lt $allTasks.Count; $i++) {
        $name = $allTasks[$i]
        $task = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
        if (!$task) {
            if ($i -lt 3) { throw "Required task $name not found." }
            continue
        }
        if ($task.State -ne 'Disabled') {
            throw "Task $name is $($task.State), expected Disabled. Run the old restore first."
        }
    }

    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backup = "C:\Program Files\SwitchboardTrial-backup-$stamp"
    # F5/P2-3(b): Reject pre-existing directory and verify protected Admin+SYSTEM ACL.
    New-ProtectedAdminDirectory $backup
    $old = @(Move-Items $root $backup $items)
    $backedUp = $true
    # Normal window opens Guard only after seeing this line.
    Say "BACKED UP to ${backup}: $($old -join ', ')"

    $code = -1
    try { $code = Invoke-Checks 'Permit' } catch { Say 'Permit did not start' }
    Say "PERMIT EXIT $code"
    $told = $script:said
    if ($code -ne 0) {
        if (!$told) { Say "PERMIT EXIT $code" }
        Invoke-Rollback $code
        exit 1
    }
    $permitSucceeded = $true

    # F5: Times only for reader-<n>.bin (all 0..9 if present). Key files are never opened.
    foreach ($key in Get-ChildItem -Force -Path $root -File | Where-Object { $_.Name -cmatch '\Areader-\d+\.bin\z' } | Sort-Object Name) {
        Say "$($key.Name) created $($key.CreationTimeUtc.ToString('u'))"
    }
    Say 'DONE'
    exit 0
} catch {
    # F1: Guarantee rollback if any failure occurs after Move-Items stripped $root.
    if ($backedUp -and !$permitSucceeded) {
        try { Invoke-Rollback -1 -EmitPermitExit } catch { Say "ROLLBACK INCOMPLETE: $($_.Exception.Message)" }
    }
    Say "STOPPED: $($_.Exception.Message)"
    exit 2
} finally {
    if ($lock) { $lock.Dispose() }
    if ($logStream) { $logStream.Dispose() }
}
