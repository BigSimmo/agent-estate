# Bench library. Dot-source the pinned isolation, store, checks and release helpers first.

function Assert-TrialBenchRoot([string]$Root) {
    foreach ($path in 'C:\','C:\Program Files',$Root) { Assert-TrialPath $path }
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $Root) 'S-1-5-19' -Directory)) { throw 'Unexpected trial root ACL' }
}

function Assert-EmptyTrialSlot([string]$Path,$Acl) {
    Assert-CheckAcl $Path $Acl
    $item = Get-Item -Force -LiteralPath $Path
    if ($item.PSIsContainer -or $item.Length -ne 0) { throw 'Trial slot must be an empty file' }
}

function Prepare-TrialSlots([string[]]$Ids) {
    $ErrorActionPreference = 'Stop'
    Assert-ReaderAdmin
    $expected = if ($Ids.Count -eq 10) { @(Get-TrialSids -All) } else { @(Get-TrialSids) }
    if ($Ids.Count -notin 3, 10 -or $expected.Count -ne $Ids.Count -or @($Ids | Sort-Object -Unique).Count -ne $Ids.Count -or
        ($Ids -join ',') -cne ($expected -join ',')) { throw 'Unexpected trial identities' }

    $root = 'C:\Program Files\SwitchboardTrial'
    Assert-TrialBenchRoot $root
    $missing = @()
    $acl = @((Get-CheckAcl $Ids[2]),(Get-CheckAcl $Ids[1]))
    foreach ($slot in 0..49) {
        $file = "$root\slot-$slot.json"
        if (!(Test-Path -LiteralPath $file)) { $missing += $slot; continue }
        Assert-EmptyTrialSlot $file $acl[$slot % 2]
    }
    # Reconcile every existing slot before writing any missing slot.
    foreach ($slot in $missing) {
        $file = "$root\slot-$slot.json"
        $expectedAcl = $acl[$slot % 2]
        New-ReaderFile $file $expectedAcl ([byte[]]::new(0))
        Assert-EmptyTrialSlot $file $expectedAcl
    }
}

function Stop-OwnedTrialProcess($Process) {
    if ($null -eq $Process) { return }
    try {
        if (!$Process.HasExited) {
            try { $Process.Kill() }
            catch [InvalidOperationException] { if (!$Process.HasExited) { throw } }
            finally {
                if (!$Process.WaitForExit(6000)) { throw 'Trial process shutdown was not confirmed' }
            }
        }
    } finally { $Process.Dispose() }
}

function Stop-OwnedTrialPair($Desktop,$Guard) {
    $failed = @()
    try { Stop-OwnedTrialProcess $Desktop } catch { $failed += 'desktop' }
    try { Stop-OwnedTrialProcess $Guard } catch { $failed += 'guard' }
    if ($failed.Count) { throw ('Trial cleanup failed: ' + ($failed -join ', ')) }
}

function Wait-TrialDesktopPair($Desktop,$Guard,[Diagnostics.Stopwatch]$Clock) {
    $bound = (48 * 60 + 10) * 60 * 1000
    try {
        while (($remaining = $bound - $Clock.ElapsedMilliseconds) -gt 0) {
            if ($Desktop.WaitForExit([int][Math]::Min(500, $remaining))) { return $Desktop.ExitCode }
            if ($Guard.HasExited) {
                # The elevated preflight stops the relay. Give the desktop EOF path
                # enough time to abort its exact gateway run before forced cleanup.
                if (!$Desktop.WaitForExit(30000)) { throw 'Forced desktop stop. Remote cancellation unconfirmed. Do not retry.' }
                throw 'Trial guard exited before desktop shutdown'
            }
        }
        throw 'Trial desktop supervision timed out'
    } finally { Stop-OwnedTrialPair $Desktop $Guard }
}

function Start-TrialDesktop([switch]$SuperviseGuard) {
    $ErrorActionPreference = 'Stop'
    if (Get-Variable -Name TrialDesktopLaunchAttempted -Scope Script -ErrorAction SilentlyContinue) {
        throw 'Trial desktop launch already attempted'
    }
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $desktop = $me.User.Value
        if ($desktop -cnotmatch '\AS-1-5-21(?:-\d+){4}\z' -or
            [Security.Principal.WindowsPrincipal]::new($me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'The trial desktop requires the non-elevated desktop user'
        }
    } finally { $me.Dispose() }

    $ids = @(Get-TrialSids)
    if ($ids.Count -notin 3, 10 -or @($ids | Sort-Object -Unique).Count -ne $ids.Count) { throw 'Unexpected trial identities' }
    $root = 'C:\Program Files\SwitchboardTrial'
    $image = "$root\SwitchboardSession.exe"
    $hash = '0C5B184F0C2A47A319F05E493B164C9356D22542E65B3B2442ECBF5D2C82DD8C'
    # The desktop can traverse the trial root, whose ACL is checked by the administrator.
    # The image and release working directory grant the desktop explicit access.
    $working = "$root\release1"
    foreach ($path in 'C:\','C:\Program Files',$image) { Assert-TrialPath $path }
    Assert-SessionReleaseObject $working (New-SessionReleaseAcl ($ids + $desktop) -Directory) -Directory
    $guard = $session = $null
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        $held = [IO.File]::Open($image,'Open','Read','Read')
        $guardHeld = $null
        try {
            Assert-SessionReleaseObject $image (New-SessionReleaseAcl @($ids[0],$desktop)) $hash
            if ($SuperviseGuard) {
                $guardImage = "$root\SwitchboardGuard.exe"
                $guardHash = '01E55DA06BC76832F01625059FBBC2682B38B608CEB9C6C828E67C82A1439FFB'
                Assert-TrialPath $guardImage
                $guardHeld = [IO.File]::Open($guardImage,'Open','Read','Read')
                Assert-SessionReleaseObject $guardImage (New-SessionReleaseAcl (@($ids[1..($ids.Count - 1)]) + $desktop)) $guardHash
            }
            $script:TrialDesktopLaunchAttempted = $true
            if ($SuperviseGuard) {
                $guard = Start-Process -FilePath $guardImage -WorkingDirectory $working -ArgumentList ('desktop ' + ($ids -join ',')) -WindowStyle Hidden -PassThru
                if ($guard.HasExited) { throw 'Trial guard exited during launch' }
            }
            $session = Start-Process -FilePath $image -WorkingDirectory $working -ArgumentList 'desktop' -WindowStyle Hidden -PassThru
        } finally {
            if ($null -ne $guardHeld) { $guardHeld.Dispose() }
            $held.Dispose()
        }
    } catch {
        if ($SuperviseGuard) { Stop-OwnedTrialPair $session $guard }
        throw
    }
    if (!$SuperviseGuard) { return $session }
    Wait-TrialDesktopPair $session $guard $clock
}

function Invoke-TrialDesktop {
    Start-TrialDesktop -SuperviseGuard
}

function Get-TrialDesktopProcess([string]$Name,[string]$Suffix) {
    Get-CimInstance Win32_Process -Filter "Name='$Name'" -ErrorAction Stop |
        Where-Object { $_.ExecutablePath -ieq "C:\Program Files\SwitchboardTrial\$Name" -and $_.CommandLine -and
            $_.CommandLine.TrimEnd().EndsWith($Suffix,[StringComparison]::Ordinal) }
}

# Stop the relay task first. Its closed pipe lets the desktop end its own run before any forced stop.
function Stop-TrialDesktop([string[]]$Ids) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count -and $clock.Elapsed.TotalSeconds -lt 30) {
        Start-Sleep -Milliseconds 500
    }
    $forced = $false
    foreach ($item in @(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop')) {
        $forced = $true
        Stop-OwnedTrialProcess (Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue)
    }
    foreach ($item in @(Get-TrialDesktopProcess 'SwitchboardGuard.exe' (' desktop ' + ($Ids -join ',')))) {
        Stop-OwnedTrialProcess (Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue)
    }
    if ($forced) { throw 'Forced desktop stop. Remote cancellation unconfirmed.' }
}
