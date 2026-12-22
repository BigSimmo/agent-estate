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
    $expected = @(Get-TrialSids)
    if ($Ids.Count -ne 3 -or $expected.Count -ne 3 -or @($Ids | Sort-Object -Unique).Count -ne 3 -or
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

function Start-TrialDesktop {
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
    if ($ids.Count -ne 3 -or @($ids | Sort-Object -Unique).Count -ne 3) { throw 'Unexpected trial identities' }
    $root = 'C:\Program Files\SwitchboardTrial'
    $image = "$root\SwitchboardSession.exe"
    $hash = 'E9F9F54721268825D2D87CC6B069ED1AD758E66EB0EA38B0BFDA449A85C5A8AD'
    # The desktop can traverse the trial root, whose ACL is checked by the administrator.
    # The image and release working directory grant the desktop explicit access.
    $working = "$root\release1"
    foreach ($path in 'C:\','C:\Program Files',$image) { Assert-TrialPath $path }
    Assert-SessionReleaseObject $working (New-SessionReleaseAcl ($ids + $desktop) -Directory) -Directory
    $held = [IO.File]::Open($image,'Open','Read','Read')
    try {
        Assert-SessionReleaseObject $image (New-SessionReleaseAcl @($ids[0],$desktop)) $hash
        $script:TrialDesktopLaunchAttempted = $true
        Start-Process -FilePath $image -WorkingDirectory $working -ArgumentList 'desktop' -WindowStyle Hidden -PassThru
    } finally { $held.Dispose() }
}
