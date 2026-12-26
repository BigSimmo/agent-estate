# Dot-source after switchboard-key.ps1. Changes only the few answering files that differ from the installed release, and
# keeps the earlier ones, so an update needs no new install, sign-in or pairing. Runs with everyday answering off.
# The release installed on 26 December 2026 (cc17dda5), for the files that this version changes.
$EarlierSourcePins=@{
    'release1\vm\switchboard\agents.mjs'='FA6C058CA6E0B9C8E83787F92BADEAA213DB04C9B75566BD42995CD4C9F6F00B'
    'release1\vm\switchboard\api-answer.mjs'='07099F7C8AD55418B1C9BE3E56478041FCA3FE2593B7D34A5064F3991044A742'
    'release1\vm\switchboard\pc-line.mjs'='A0D5B7B3BC46C9348E3213AA067328CD1C8CAA75BFF6FC0B6B97ADB05DB1E443'
}
$KeptFolder="$TrialRoot\earlier-release"

# Every installed file must be this version's or, for the three above, the earlier one. One may be missing after a cut-off swap.
function Get-UpdateState($Acl) {
    $state=@{}
    foreach ($name in $SourcePins.Keys) {
        $path="$TrialRoot\$name"
        if (!$EarlierSourcePins.ContainsKey($name)) { Assert-SessionReleaseObject $path $Acl $SourcePins[$name]; continue }
        if (!(Test-Path -LiteralPath $path)) { $state[$name]='missing'; continue }
        Assert-SessionReleaseObject $path $Acl
        $state[$name]=(Get-FileHash -LiteralPath $path).Hash
        if ($state[$name] -notin $SourcePins[$name],$EarlierSourcePins[$name]) { throw "Not a known release file: $name" }
    }
    $state
}

# Two renames for each file. The old file is moved into the kept folder, never deleted.
function Switch-StandingFiles($Acl,$Want,[hashtable]$Bytes,[scriptblock]$Check) {
    $state=Get-UpdateState $Acl
    $stamp=[DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff')
    foreach ($name in $EarlierSourcePins.Keys) {
        if ($state[$name] -ceq $Want[$name]) { continue }
        $path="$TrialRoot\$name"
        $leaf=[IO.Path]::GetFileName($path)
        $new="$KeptFolder\$leaf.new-$stamp"
        New-ReaderFile $new $Acl $Bytes[$name]
        Assert-SessionReleaseObject $new $Acl $Want[$name]
        if ($Check) { & $Check }
        if (Test-Path -LiteralPath $path) { [IO.File]::Move($path,"$KeptFolder\$leaf.old-$stamp") }
        [IO.File]::Move($new,$path)
    }
    # A stop that appeared during the last swap is reported too.
    if ($Check) { & $Check }
    foreach ($name in $EarlierSourcePins.Keys) { Assert-SessionReleaseObject "$TrialRoot\$name" $Acl $Want[$name] }
}

function Get-WholeRelease($Acl) {
    $state=Get-UpdateState $Acl
    foreach ($which in @{new=$SourcePins},@{earlier=$EarlierSourcePins}) {
        foreach ($name in $which.Keys) { if (!@($EarlierSourcePins.Keys | Where-Object { $state[$_] -cne $which[$name][$_] }).Count) { return $name } }
    }
    'mixed'
}

function Read-KeptFiles($Acl) {
    $bytes=@{}
    foreach ($name in $EarlierSourcePins.Keys) {
        $kept="$KeptFolder\$([IO.Path]::GetFileName($name))"
        Assert-SessionReleaseObject $kept $Acl $EarlierSourcePins[$name]
        $bytes[$name]=Read-SessionReleasePin $kept $EarlierSourcePins[$name]
    }
    $bytes
}

function Update-StandingRelease([string[]]$Ids,$Config,[switch]$Back) {
    $acl=New-SessionReleaseAcl ($Ids + $Config.account)
    $folderAcl=New-TrialAcl 'S-1-5-18' -Directory
    $null=Get-UpdateState $acl
    Assert-KeyStep $Ids
    if ($Back) {
        if (!(Test-Path -LiteralPath $KeptFolder)) { throw 'There is no earlier release to put back' }
        Assert-SessionReleaseObject $KeptFolder $folderAcl -Directory
        $kept=Read-KeptFiles $acl
        $want=$EarlierSourcePins; $bytes=$kept
    } else {
        $manifest=Get-StandingManifest $TrialRoot
        $want=$SourcePins; $bytes=@{}
        foreach ($name in $EarlierSourcePins.Keys) { $bytes[$name]=Read-SessionReleasePin $manifest[$name].Source $manifest[$name].Hash }
        # Copies of the earlier files come first, so there is always a way back.
        if (!(Test-Path -LiteralPath $KeptFolder)) { $null=[IO.Directory]::CreateDirectory($KeptFolder,$folderAcl) }
        Assert-SessionReleaseObject $KeptFolder $folderAcl -Directory
        foreach ($name in $EarlierSourcePins.Keys) {
            $kept="$KeptFolder\$([IO.Path]::GetFileName($name))"
            if (Test-Path -LiteralPath $kept) { continue }
            # It gets its real name only once it is whole, so a power cut can't leave a damaged copy under that name.
            $part="$kept.part-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff'))"
            New-ReaderFile $part $acl (Read-SessionReleasePin "$TrialRoot\$name" $EarlierSourcePins[$name])
            Assert-SessionReleaseObject $part $acl $EarlierSourcePins[$name]
            [IO.File]::Move($part,$kept)
        }
        $kept=Read-KeptFiles $acl
    }
    # Either direction stops at a stop. The one thing still done then is to leave a whole release instead of a mixture.
    try { Switch-StandingFiles $acl $want $bytes { Assert-KeyStep $Ids } }
    catch {
        $reason=$_.Exception.Message
        try {
            if ((Get-WholeRelease $acl) -eq 'mixed') { Switch-StandingFiles $acl $EarlierSourcePins $kept }
            $whole=Get-WholeRelease $acl
        } catch { throw "$reason. The answering files are a mixture, and will not start. Run RestoreUpdate" }
        throw "$reason. The $whole files are in place, all of them"
    }
}

# The one key for the paid answers. It goes only into the account's own profile, which the owner's programs can't read.
function Set-PaidKey([string[]]$Ids,$Config,[string]$Text) {
    if ($Text -cne 'remove' -and $Text -cnotmatch '\Ask-or-v1-[A-Za-z0-9_-]{20,200}\z') { throw 'That is not an OpenRouter key' }
    Assert-KeyStep $Ids
    $folder="$(Get-StandingProfile $Config.account)\AppData\Local\switchboard\keys"
    $file="$folder\openrouter.key"
    $null=New-Item -ItemType Directory -Force -Path $folder
    Assert-TrialPath $folder
    $new="$file.new-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff'))"
    if ($Text -cne 'remove') {
        # Its own access list applies before the first byte, whatever the folder would pass on.
        $acl=New-TrialAcl $Config.account
        New-ReaderFile $new $acl ([Text.Encoding]::ASCII.GetBytes($Text))
        Assert-SessionReleaseObject $new $acl
        if ([IO.File]::ReadAllText($new) -cne $Text) { throw 'The key was not written' }
    }
    if ($Text -cne 'remove') {
        try {
            # One step, so the last key keeps working until this one is in its place. Windows carries the last file's access
            # list over, so a last key with any other list goes first.
            if (Test-Path -LiteralPath $file) {
                try { Assert-SessionReleaseObject $file $acl } catch { Assert-TrialPath $file; [IO.File]::Delete($file) }
            }
            if (Test-Path -LiteralPath $file) { [IO.File]::Replace($new,$file,[NullString]::Value) } else { [IO.File]::Move($new,$file) }
        } catch { $failed=$_; [IO.File]::Delete($new); throw $failed }
        Assert-SessionReleaseObject $file $acl
    }
    # Any left from a cut-off attempt, and with remove the key itself.
    foreach ($old in @(Get-ChildItem -LiteralPath $folder -File -Force | Where-Object { $_.Name -like 'openrouter.key*' -and ($Text -ceq 'remove' -or $_.FullName -ne $file) })) {
        Assert-TrialPath $old.FullName
        [IO.File]::Delete($old.FullName)
    }
    if ($Text -ceq 'remove') { return 'The paid key is removed from this PC.' }
    'The paid key is in place.'
}
