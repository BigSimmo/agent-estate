# Dot-source after switchboard-key.ps1. Changes only the few answering files that differ from the installed release, and
# keeps the earlier ones, so an update needs no new install, sign-in or pairing. Runs with everyday answering off.
# Each earlier release that this version can be put over, newest first, and the folder that keeps its files. '' means no such file.
$EarlierReleases=[ordered]@{
    # Claude on its own plan, the everyday release in place on 27 December 2026.
    'earlier-release-claude'=@{
        'release1\vm\switchboard\agents.mjs'='58FF7C63CD8743223E671A9BEFCEEAC84339EFFFFB1CE580C462C4472A945A0C'
        'release1\vm\switchboard\hermes-answer.py'='D188B400AD0C6EFC10FB36D0428F3ECA5A59523E3C78F02B911F7E58854D855F'
        'release1\vm\switchboard\hermes-signin.mjs'='999E43F6E8D62114E244209E9FB4D04F6DB3AFE1DC1C2E28D582042EA1810BDE'
        'release1\vm\switchboard\host.mjs'='A8BD7432828E8F2D891C03A447B6A30F1D835CB7477BC8B3197DFEF8A0DFEFDC'
        'release1\vm\switchboard\pc-line.mjs'='9EFE4E462837CEEEB3694A5C214A40FC57C54BFEE41F8BBB37E42CA83BFC8FBB'
        'release1\vm\switchboard\agy-answer.mjs'='07562BC88F6E1A9BA3D96C3C71D9753524552329645EE0DEC36CA2AEF92F2705'
        'release1\vm\switchboard\agy-signin.mjs'='CBFB57CFE168DE9906A0C91D25C8EBA8F9E02A76B4CEDCC11084721869DA1CC7'
        'release1\vm\switchboard\claude-answer.mjs'='040366E865851FD540D2209CF7696A92ED237495794DA1F64DD3F947B97FF65B'
        'release1\vm\switchboard\claude-signin.mjs'='B10D95538483D3C7B5EFA72AF3F3268FC9A95D3AEA21CD605CB8A3DBEB0BD94A'
    }
    # Antigravity and Grok on their own plans (89ccfe51), 26 December 2026.
    'earlier-release-antigravity'=@{
        'release1\vm\switchboard\agents.mjs'='B3DCB4234439CD7036E81E7C63B73892D0DFE359D62033F0EA8197FDD2223555'
        'release1\vm\switchboard\hermes-answer.py'='D188B400AD0C6EFC10FB36D0428F3ECA5A59523E3C78F02B911F7E58854D855F'
        'release1\vm\switchboard\hermes-signin.mjs'='999E43F6E8D62114E244209E9FB4D04F6DB3AFE1DC1C2E28D582042EA1810BDE'
        'release1\vm\switchboard\host.mjs'='A8BD7432828E8F2D891C03A447B6A30F1D835CB7477BC8B3197DFEF8A0DFEFDC'
        'release1\vm\switchboard\pc-line.mjs'='17738343CA9AEBECE08398F535AC0784074581115406E4172A022DC88B686624'
        'release1\vm\switchboard\agy-answer.mjs'='07562BC88F6E1A9BA3D96C3C71D9753524552329645EE0DEC36CA2AEF92F2705'
        'release1\vm\switchboard\agy-signin.mjs'='CBFB57CFE168DE9906A0C91D25C8EBA8F9E02A76B4CEDCC11084721869DA1CC7'
        'release1\vm\switchboard\claude-answer.mjs'=''
        'release1\vm\switchboard\claude-signin.mjs'=''
    }
    # Grok on its own plan (499f0e47), 26 December 2026.
    'earlier-release-grok'=@{
        'release1\vm\switchboard\agents.mjs'='F102084F8ABE4E3B0A7F549F8F9ED048BA588FDFB4C05BEB83C43D037241BD27'
        'release1\vm\switchboard\hermes-answer.py'='E72935325A9ABFE19EAF3E7D350D4FFE7EDEDF605A8DEAF500296BFE6AB21A53'
        'release1\vm\switchboard\hermes-signin.mjs'='999E43F6E8D62114E244209E9FB4D04F6DB3AFE1DC1C2E28D582042EA1810BDE'
        'release1\vm\switchboard\host.mjs'='7861778A25055A70B87EF5C7B42FF040EE4E00CCEA47E1ECD92D4B5A6666AC55'
        'release1\vm\switchboard\pc-line.mjs'='25959AA4F1D0717E648012BC50FB4A108B15868939149B8CA7C622F0F0221595'
        'release1\vm\switchboard\agy-answer.mjs'=''
        'release1\vm\switchboard\agy-signin.mjs'=''
        'release1\vm\switchboard\claude-answer.mjs'=''
        'release1\vm\switchboard\claude-signin.mjs'=''
    }
    # The first everyday release (cc17dda5), 26 December 2026.
    'earlier-release'=@{
        'release1\vm\switchboard\agents.mjs'='FA6C058CA6E0B9C8E83787F92BADEAA213DB04C9B75566BD42995CD4C9F6F00B'
        'release1\vm\switchboard\hermes-answer.py'='E9A541AA6DFAA36B098B06664C1C7E0E81F878A3373AE6A2770C6FBBB8ABB455'
        'release1\vm\switchboard\hermes-signin.mjs'='89E29A600A86C1E52D880D33E1998591383134378D4F0998DC5E282A7D4322FC'
        'release1\vm\switchboard\host.mjs'='7861778A25055A70B87EF5C7B42FF040EE4E00CCEA47E1ECD92D4B5A6666AC55'
        'release1\vm\switchboard\pc-line.mjs'='A0D5B7B3BC46C9348E3213AA067328CD1C8CAA75BFF6FC0B6B97ADB05DB1E443'
        'release1\vm\switchboard\agy-answer.mjs'=''
        'release1\vm\switchboard\agy-signin.mjs'=''
        'release1\vm\switchboard\claude-answer.mjs'=''
        'release1\vm\switchboard\claude-signin.mjs'=''
    }
}
$ChangedFiles=@($EarlierReleases['earlier-release'].Keys | Sort-Object)

# Every installed file must be this version's or, for the changed ones, an earlier one. One may be missing after a cut-off swap.
function Get-UpdateState($Acl) {
    $state=@{}
    foreach ($name in $SourcePins.Keys) {
        $path="$TrialRoot\$name"
        if ($name -cnotin $ChangedFiles) { Assert-SessionReleaseObject $path $Acl $SourcePins[$name]; continue }
        if (!(Test-Path -LiteralPath $path)) { $state[$name]=''; continue }
        Assert-SessionReleaseObject $path $Acl
        $state[$name]=(Get-FileHash -LiteralPath $path).Hash
        if ($state[$name] -notin (@($SourcePins[$name]) + @($EarlierReleases.Values | ForEach-Object { $_[$name] }))) { throw "Not a known release file: $name" }
    }
    $state
}

# Two renames for each file. The old file is moved into the kept folder, never deleted.
function Switch-StandingFiles($Acl,$Want,[hashtable]$Bytes,[string]$Folder,[scriptblock]$Check) {
    $state=Get-UpdateState $Acl
    $stamp=[DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff')
    foreach ($name in $ChangedFiles) {
        if ($state[$name] -ceq $Want[$name]) { continue }
        $path="$TrialRoot\$name"
        $leaf=[IO.Path]::GetFileName($path)
        $new="$Folder\$leaf.new-$stamp"
        if ($Want[$name]) {
            New-ReaderFile $new $Acl $Bytes[$name]
            Assert-SessionReleaseObject $new $Acl $Want[$name]
        }
        if ($Check) { & $Check }
        if (Test-Path -LiteralPath $path) { [IO.File]::Move($path,"$Folder\$leaf.old-$stamp") }
        if ($Want[$name]) { [IO.File]::Move($new,$path) }
    }
    # A stop that appeared during the last swap is reported too.
    if ($Check) { & $Check }
    if (!(Test-WholeRelease (Get-UpdateState $Acl) $Want)) { throw 'The answering files changed during the swap' }
}

function Test-WholeRelease($State,$Want) { !@($ChangedFiles | Where-Object { $State[$_] -cne $Want[$_] }).Count }

# Before its first swap, every update notes which release it started from. The notes are numbered, so a clock that is put
# back can't change their order. The last one is returned.
function Get-ReplacedNote {
    $kept=@($EarlierReleases.Keys | ForEach-Object { "$TrialRoot\$_" } | Where-Object { Test-Path -LiteralPath $_ })
    $kept | ForEach-Object { Get-ChildItem -File -Force -LiteralPath $_ } | Where-Object { $_.Name -match '\Areplaced-\d{6}\z' } | Sort-Object Name | Select-Object -Last 1
}

# Where a file of an earlier release is: in the kept folder or, if the update that made the folder didn't change that file
# and so kept no copy, still in place.
function Get-KeptFile([string]$Folder,[string]$Name,$Release) {
    $kept="$Folder\$([IO.Path]::GetFileName($Name))"
    if (Test-Path -LiteralPath $kept) { return $kept }
    $path="$TrialRoot\$Name"
    if ((Test-Path -LiteralPath $path) -and (Get-FileHash -LiteralPath $path).Hash -ceq $Release[$Name]) { return $path }
}

# The release that is in place. After a cut-off swap, the one that the last update here started from, which it noted before
# its first swap. An update by an earlier version of this script left no note, and kept only one release.
function Get-EarlierRelease($State) {
    foreach ($folder in $EarlierReleases.Keys) { if (Test-WholeRelease $State $EarlierReleases[$folder]) { return $folder } }
    $note=Get-ReplacedNote
    if ($note) { return $note.Directory.Name }
    foreach ($folder in $EarlierReleases.Keys) {
        $release=$EarlierReleases[$folder]
        if ((Test-Path -LiteralPath "$TrialRoot\$folder") -and !@($ChangedFiles | Where-Object { $release[$_] -and !(Get-KeptFile "$TrialRoot\$folder" $_ $release) }).Count) { return $folder }
    }
}

function Read-KeptFiles($Acl,[string]$Folder,$Release) {
    $bytes=@{}
    foreach ($name in $ChangedFiles) {
        if (!$Release[$name]) { continue }
        $kept=Get-KeptFile $Folder $name $Release
        if (!$kept) { throw "The kept release has no $([IO.Path]::GetFileName($name))" }
        Assert-SessionReleaseObject $kept $Acl $Release[$name]
        $bytes[$name]=Read-SessionReleasePin $kept $Release[$name]
    }
    $bytes
}

function Update-StandingRelease([string[]]$Ids,$Config,[switch]$Back) {
    $acl=New-SessionReleaseAcl ($Ids + $Config.account)
    $folderAcl=New-TrialAcl 'S-1-5-18' -Directory
    $state=Get-UpdateState $acl
    Assert-KeyStep $Ids
    $which=Get-EarlierRelease $state
    if (!$Back -and (Test-WholeRelease $state $SourcePins)) { return }
    if (!$which) { throw 'There is no earlier release to put back' }
    $folder="$TrialRoot\$which"
    $release=$EarlierReleases[$which]
    if ($Back) {
        if (!(Test-Path -LiteralPath $folder)) { throw 'There is no earlier release to put back' }
        Assert-SessionReleaseObject $folder $folderAcl -Directory
        $kept=Read-KeptFiles $acl $folder $release
        $want=$release; $bytes=$kept
    } else {
        $manifest=Get-StandingManifest $TrialRoot
        $want=$SourcePins; $bytes=@{}
        foreach ($name in $ChangedFiles) { $bytes[$name]=Read-SessionReleasePin $manifest[$name].Source $manifest[$name].Hash }
        # Copies of the earlier files come first, so there is always a way back.
        if (!(Test-Path -LiteralPath $folder)) { $null=[IO.Directory]::CreateDirectory($folder,$folderAcl) }
        Assert-SessionReleaseObject $folder $folderAcl -Directory
        foreach ($name in $ChangedFiles) {
            $kept="$folder\$([IO.Path]::GetFileName($name))"
            if (!$release[$name] -or (Test-Path -LiteralPath $kept)) { continue }
            # It gets its real name only once it is whole, so a power cut can't leave a damaged copy under that name.
            $part="$kept.part-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff'))"
            New-ReaderFile $part $acl (Read-SessionReleasePin "$TrialRoot\$name" $release[$name])
            Assert-SessionReleaseObject $part $acl $release[$name]
            [IO.File]::Move($part,$kept)
        }
        $kept=Read-KeptFiles $acl $folder $release
        $last=Get-ReplacedNote
        $number=if ($last) { [int]$last.Name.Substring(9) + 1 } else { 1 }
        New-ReaderFile "$folder\replaced-$($number.ToString('D6'))" $acl ([byte[]]@(1))
    }
    # Either direction stops at a stop. The one thing still done then is to leave a whole release instead of a mixture.
    try { Switch-StandingFiles $acl $want $bytes $folder { Assert-KeyStep $Ids } }
    catch {
        $reason=$_.Exception.Message
        try {
            $now=Get-UpdateState $acl
            if (!(Test-WholeRelease $now $SourcePins) -and !(Test-WholeRelease $now $release)) { Switch-StandingFiles $acl $release $kept $folder }
            $whole=if (Test-WholeRelease (Get-UpdateState $acl) $SourcePins) { 'new' } else { 'earlier' }
        } catch { throw "$reason. The answering files are a mixture, and will not start. Run RestoreUpdate" }
        throw "$reason. The $whole files are in place, all of them"
    }
}
