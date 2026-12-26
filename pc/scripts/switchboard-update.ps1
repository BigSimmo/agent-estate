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
    foreach ($name in $EarlierSourcePins.Keys) { Assert-SessionReleaseObject "$TrialRoot\$name" $Acl $Want[$name] }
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
        # No stop check between the files: finishing leaves one whole release in place, and starts nothing.
        Switch-StandingFiles $acl $EarlierSourcePins (Read-KeptFiles $acl)
        return
    }
    $manifest=Get-StandingManifest $TrialRoot
    $bytes=@{}
    foreach ($name in $EarlierSourcePins.Keys) { $bytes[$name]=Read-SessionReleasePin $manifest[$name].Source $manifest[$name].Hash }
    # Copies of the earlier files come first, so there is always a way back.
    if (!(Test-Path -LiteralPath $KeptFolder)) { $null=[IO.Directory]::CreateDirectory($KeptFolder,$folderAcl) }
    Assert-SessionReleaseObject $KeptFolder $folderAcl -Directory
    foreach ($name in $EarlierSourcePins.Keys) {
        $kept="$KeptFolder\$([IO.Path]::GetFileName($name))"
        if (Test-Path -LiteralPath $kept) { continue }
        New-ReaderFile $kept $acl (Read-SessionReleasePin "$TrialRoot\$name" $EarlierSourcePins[$name])
    }
    $kept=Read-KeptFiles $acl
    try { Switch-StandingFiles $acl $SourcePins $bytes { Assert-KeyStep $Ids } }
    catch {
        $reason=$_.Exception.Message
        try { Switch-StandingFiles $acl $EarlierSourcePins $kept } catch { throw "$reason. The earlier files are not all back. Run RestoreUpdate" }
        throw "$reason. The earlier files are back"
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
    if (Test-Path -LiteralPath $file) { Assert-TrialPath $file }
    if ($Text -ceq 'remove') { [IO.File]::Delete($file); return 'The paid key is removed from this PC.' }
    Invoke-StandingIcacls @($folder,'/setowner','*S-1-5-32-544')
    [IO.File]::WriteAllText($file,$Text)
    Invoke-StandingIcacls @($file,'/reset')
    Invoke-StandingIcacls @($file,'/setowner','*S-1-5-32-544')
    'The paid key is in place.'
}
