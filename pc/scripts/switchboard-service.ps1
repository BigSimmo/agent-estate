# The everyday Switchboard host. Run from a reviewed checkout in an administrator window, as the PC's owner.
# Install creates the separate Windows account and its copy of the release. Start and Stop turn answering on and off.
# Undo puts the earlier release back. Nothing here reads a key or deletes a file.
[CmdletBinding()]
param([ValidateSet('Preview','Install','Start','Stop','Undo','Answer')][string]$ServiceAction='Preview')
$ErrorActionPreference='Stop'
$AccountName='SwitchboardHost'
$AccountTag='Everyday Switchboard answering account v1'
$LibraryPins=[ordered]@{
    # BEGIN LIBRARY PINS
    'switchboard-isolation.ps1'='4240943160D4833D86B6C359BDAEFA29376E28A659677C5F798ED87573F7BA6F'
    'switchboard-store.ps1'='2C4930E6399FC9B17C1D287AE385D49B25E7A7C563B9D4B0B13AE7961F04B84A'
    'switchboard-owner.ps1'='548B06129709A10F60AEC81ED5446E8D33574D47E25114C89477A4427A9B6FF1'
    'switchboard-release.ps1'='F21751127CADB3BA90C2B3BD39A8D0CD7665BC82EACCA650D225FBC77463F6CC'
    'switchboard-trial-tasks.ps1'='D1DAD0EDA9981A85F804459D4C12D3704260D44EDB268E28EBD22EC122AFE898'
    'switchboard-desktop-trial.ps1'='D0FEEEF3C88B25AE8D049A03C76E7CBF93EFBC0847BF02678C631D0478F086FC'
    'switchboard-standing.ps1'='0CC563846BB96BAAB94A8FC8D96BC45F6D9E4A63857BD5BF11B7B877367D35B6'
    # END LIBRARY PINS
}
# Shared rules at ai-rules 249d1097. Update these together with the PC's copy.
$pins=@{
    'hardstops.mjs'='BBB5249F81E7FCF8081DAF8E0556F66823047C800A11672CCE1541175032A7E0'
    'protect-ward-flow.mjs'='71BD8380E1E1CF2F4CC5AF36A04E52EF6E5704F6C2E2A107F17396517CFAC155'
    'save-before-delete.mjs'='B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'
}
$SourcePins=[ordered]@{
    # BEGIN SOURCE PINS
    'release1\vm\switchboard\agents.mjs'='FA6C058CA6E0B9C8E83787F92BADEAA213DB04C9B75566BD42995CD4C9F6F00B'
    'release1\vm\switchboard\pc-session.mjs'='06BA1F6A1A3B12BC9C077531A12A174FE482DBD0AF3AC777D8D31EDD2FA8ABD2'
    'release1\vm\switchboard\pc-line.mjs'='72F0AB1E6DCFC02A3910AA0348BF68AEDBC231EF599CFE9D8994B1776B0E8A6D'
    'release1\vm\switchboard\pc-pipe.mjs'='907C0468DB4CEF33B60D93077FA9561548E79BE98ED998072B94CF8F0D0F1A24'
    'release1\vm\switchboard\host.mjs'='7861778A25055A70B87EF5C7B42FF040EE4E00CCEA47E1ECD92D4B5A6666AC55'
    'release1\vm\switchboard\openclaw-answer.mjs'='195F16492F559FD92C8B4C647BE2FFF2DB3FE7EBEF05B7882CBAB4C4E37D4C01'
    'release1\vm\switchboard\hermes-answer.py'='2566AFCB4D5E73E5D5D46D49921A3AC439098A32F509D8F8283ACF944DAADD2C'
    'release1\vm\switchboard\hermes-cloud-ssh.mjs'='C5EF0146E1EF8693D6F2DC6A5D0EC9504CB1CAEC3BEA284E1E519BE6A3E25C3F'
    'release1\vm\switchboard\hermes-cloud-answer.py'='0739BF4CBD0FB9262CA9CECF79AACDCFB5A45CDBED916D6426F64253724E8241'
    'release1\vm\switchboard\api-answer.mjs'='07099F7C8AD55418B1C9BE3E56478041FCA3FE2593B7D34A5064F3991044A742'
    'release1\vm\switchboard\pc-send.mjs'='C8E9AB00535F3709289F37D930DC97F64C9B162364C3CA06ECB9E6CE265E3205'
    'release1\vm\switchboard\trial-sender.mjs'='2555934C25ED1F04556A5145227FE952AB561F9FD7E76D6C8CBB2AEB5E3DBE4B'
    'release1\vm\switchboard\trial.mjs'='7723246461D21A9730D0391FA61A23A841CB68EBD83A362D01DE375CD14EFF4A'
    'release1\pc\worker\vendor\patient-filter.mjs'='6C32113CBE1C45787C555575E36739E66FFE27F478476A8CA39AD2EC3D46B3EA'
    'release1\pc\worker\vendor\sensitive-patterns.json'='DB7BA99793BFDE18262912D8CC696CACA51942668217FA1961C85DE26F44F2D5'
    # END SOURCE PINS
}
$ProgramPins=@{
    'SwitchboardSession.exe'='0C5B184F0C2A47A319F05E493B164C9356D22542E65B3B2442ECBF5D2C82DD8C'
    'SwitchboardSend.exe'='AADC85DDC2F37B5BC0A7E533E4B65D00E10A5C741E79E144364B566A5FF01E07'
}
$NodePin='3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237'
$RulesRoot='C:\Users\joshs\ai-rules'
$EarlierParts='SwitchboardDesktop.exe','SwitchboardSession.exe','SwitchboardSend.exe','SwitchboardSendV2.exe','SwitchboardGuard.exe','pc-send-checked.mjs','release1'

function Get-StandingManifest([string]$Earlier) {
    $source=[IO.Path]::GetFullPath("$PSScriptRoot\..\..")
    $manifest=@{}
    foreach ($name in $SourcePins.Keys) { $manifest[$name]=@{Source="$source\$($name.Substring(9))";Hash=$SourcePins[$name]} }
    foreach ($name in $pins.Keys) { $manifest["release1\guards\$name"]=@{Source="$RulesRoot\$name";Hash=$pins[$name]} }
    foreach ($name in $ProgramPins.Keys) { $manifest[$name]=@{Source="$Earlier\$name";Hash=$ProgramPins[$name]} }
    $manifest
}

function New-StandingFolder([string]$Path,$Acl) {
    if (Test-Path -LiteralPath $Path) { throw 'A standing folder already exists' }
    $null=[IO.Directory]::CreateDirectory($Path,$Acl)
    Assert-SessionReleaseObject $Path $Acl -Directory
}

# A standard account of its own. It is in no group, and its random password is kept only by Windows' task scheduler.
function New-StandingAccount {
    $bytes=[byte[]]::new(36)
    $random=[Security.Cryptography.RandomNumberGenerator]::Create()
    try { $random.GetBytes($bytes) } finally { $random.Dispose() }
    $password=ConvertTo-SecureString ('aA1!' + [Convert]::ToBase64String($bytes)) -AsPlainText -Force
    $account=Get-LocalUser -Name $AccountName -ErrorAction SilentlyContinue
    if ($account) {
        if ($account.Description -cne $AccountTag) { throw 'Another account already uses this name' }
        Set-LocalUser -SID $account.SID -Password $password
        Enable-LocalUser -SID $account.SID
    } else {
        $account=New-LocalUser -Name $AccountName -Description $AccountTag -Password $password -PasswordNeverExpires -UserMayNotChangePassword
    }
    $sid=$account.SID.Value
    foreach ($group in Get-LocalGroup) {
        $members=@(try { Get-LocalGroupMember -SID $group.SID -ErrorAction Stop } catch { if ($group.SID.Value -eq 'S-1-5-32-544') { throw } })
        if (@($members | Where-Object { $_.SID.Value -eq $sid }).Count) { throw 'The standing account must be in no group' }
    }
    [pscustomobject]@{Sid=$sid;Password=$password}
}

function Import-StandingNative {
    if ('StandingNative' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
public static class StandingNative {
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    public static extern int CreateProfile(string sid, string name, StringBuilder path, uint size);
    [StructLayout(LayoutKind.Sequential)]
    struct Attributes { public int Length; public IntPtr Root, Name; public int Flags; public IntPtr Descriptor, Quality; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Text { public ushort Length, Maximum; [MarshalAs(UnmanagedType.LPWStr)] public string Value; }
    [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref Attributes attributes, uint access, out IntPtr policy);
    [DllImport("advapi32.dll")] static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, Text[] rights, uint count);
    [DllImport("advapi32.dll")] static extern uint LsaRemoveAccountRights(IntPtr policy, byte[] sid, byte all, Text[] rights, uint count);
    [DllImport("advapi32.dll")] static extern uint LsaNtStatusToWinError(uint status);
    [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr policy);
    public static void SetRights(string account, string[] names, bool add) {
        var sid = new SecurityIdentifier(account);
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        var rights = Array.ConvertAll(names, name => new Text { Value = name, Length = (ushort)(name.Length * 2), Maximum = (ushort)(name.Length * 2 + 2) });
        var attributes = new Attributes();
        IntPtr policy;
        Check(LsaOpenPolicy(IntPtr.Zero, ref attributes, 0x811, out policy)); // Create an entry, look up names, view.
        try {
            Check(add ? LsaAddAccountRights(policy, bytes, rights, (uint)rights.Length)
                : LsaRemoveAccountRights(policy, bytes, 0, rights, (uint)rights.Length));
        } finally { LsaClose(policy); }
    }
    static void Check(uint status) {
        // Removing a right from an account that holds none reports "not found".
        uint error = status == 0 ? 0 : LsaNtStatusToWinError(status);
        if (error != 0 && error != 2) throw new Win32Exception((int)error);
    }
}
'@
}

# It may run scheduled tasks. Nobody can sign in as it, at the PC or over the network.
function Set-StandingRights([string]$Sid,[switch]$Remove) {
    Import-StandingNative
    [StandingNative]::SetRights($Sid,[string[]]@('SeBatchLogonRight'),!$Remove)
    [StandingNative]::SetRights($Sid,[string[]]@('SeDenyInteractiveLogonRight','SeDenyRemoteInteractiveLogonRight','SeDenyNetworkLogonRight'),$true)
}

function Get-StandingProfile([string]$Sid) {
    $key="HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$Sid"
    if (!(Test-Path -LiteralPath $key)) {
        Import-StandingNative
        $status=[StandingNative]::CreateProfile($Sid,$AccountName,[Text.StringBuilder]::new(260),260)
        if ($status) { throw ('Windows did not create the profile: 0x{0:X8}' -f $status) }
    }
    $path=(Get-ItemProperty -LiteralPath $key).ProfileImagePath
    Assert-TrialPath $path
    $path
}

function Invoke-StandingIcacls([string[]]$Options) {
    $null=& 'C:\Windows\System32\icacls.exe' $Options
    if ($LASTEXITCODE) { throw 'Windows did not change the file access' }
}

# What the answering programs need, read only, and nothing else of the owner's. 'Files' covers the files directly in a
# folder, so a login that Hermes replaces stays readable while its other folders stay closed.
function Get-StandingAccess([string]$OwnerProfile,[string]$OwnerLocal,[string]$OwnerRoaming) {
    $hermes="$OwnerLocal\hermes"
    $list=@(
        [pscustomobject]@{Path=$hermes;Kind='Files'}
        foreach ($name in 'hermes-agent','scripts\state','agent-pauses') { [pscustomobject]@{Path="$hermes\$name";Kind='Tree'} }
        foreach ($name in 'BrowserNode','Integrations\gateway') { [pscustomobject]@{Path="$OwnerProfile\Tools\OpenClaw\$name";Kind='Tree'} }
        [pscustomobject]@{Path="$OwnerRoaming\OpenClawTray";Kind='Tree'}
    )
    # Hermes' own Python can sit in another of its folders, sometimes behind a link.
    $config=@(Get-Content -LiteralPath "$hermes\hermes-agent\venv\pyvenv.cfg") -match '^\s*home\s*='
    if ($config.Count -ne 1) { throw 'Unknown Python folder' }
    $python=($config[0] -split '=',2)[1].Trim().TrimEnd('\')
    if ($python.StartsWith("$OwnerProfile\",[StringComparison]::OrdinalIgnoreCase)) {
        $item=Get-Item -Force -LiteralPath $python
        if ($item.LinkType) {
            $list+=[pscustomobject]@{Path=$python;Kind='Link'}
            $python=@($item.Target)[0].TrimEnd('\')
        }
        if (!$python.StartsWith("$hermes\",[StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected Python folder' }
        $list+=[pscustomobject]@{Path=$python;Kind='Tree'}
    }
    foreach ($entry in $list) {
        if ([IO.Path]::GetFullPath($entry.Path) -cne $entry.Path -or
            !$entry.Path.StartsWith("$OwnerProfile\",[StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected shared folder' }
        if (!(Test-Path -LiteralPath $entry.Path -PathType Container)) { throw "Missing folder: $($entry.Path)" }
    }
    $list
}

# Parents of a shared folder reveal their own attributes and nothing inside them.
function Get-StandingParents($Access,[string]$OwnerProfile) {
    @(foreach ($entry in $Access) {
        for ($path=[IO.Path]::GetDirectoryName($entry.Path); $path.Length -ge $OwnerProfile.Length; $path=[IO.Path]::GetDirectoryName($path)) { $path }
    }) | Sort-Object -Unique
}

function Grant-StandingAccess([string]$Sid,$Access,[string]$OwnerProfile) {
    foreach ($path in Get-StandingParents $Access $OwnerProfile) { Invoke-StandingIcacls @($path,'/grant',"*${Sid}:(S,RA,X)") }
    foreach ($entry in $Access) {
        if ($entry.Kind -eq 'Tree') { Invoke-StandingIcacls @($entry.Path,'/grant',"*${Sid}:(OI)(CI)(RX)") }
        elseif ($entry.Kind -eq 'Link') { Invoke-StandingIcacls @($entry.Path,'/L','/grant',"*${Sid}:(RX)") }
        else { Invoke-StandingIcacls @($entry.Path,'/grant',"*${Sid}:(OI)(NP)(RX)") }
    }
}

function Revoke-StandingAccess([string]$Sid,$Access,[string]$OwnerProfile) {
    foreach ($entry in $Access) {
        $options=if ($entry.Kind -eq 'Link') { @($entry.Path,'/L','/remove',"*$Sid") } else { @($entry.Path,'/remove',"*$Sid") }
        Invoke-StandingIcacls $options
    }
    foreach ($path in Get-StandingParents $Access $OwnerProfile) { Invoke-StandingIcacls @($path,'/remove',"*$Sid") }
}

# The programs look in their own profile, so the same places there lead to the owner's folders. A link gives no access.
function New-StandingLinks([string]$OwnerProfile,[string]$HostProfile,[string[]]$Folders) {
    foreach ($folder in $Folders) {
        $link=$HostProfile + $folder.Substring($OwnerProfile.Length)
        $existing=Get-Item -Force -LiteralPath $link -ErrorAction SilentlyContinue
        if ($existing) {
            if ($existing.LinkType -ne 'Junction' -or @($existing.Target)[0] -ine $folder) { throw 'Unexpected folder in the host profile' }
        } else {
            $null=New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($link))
            $null=New-Item -ItemType Junction -Path $link -Target $folder
        }
    }
}

# Hermes Cloud is reached by name, so copy that one entry and the known servers. No private key is copied.
function Copy-StandingSshEntry([string]$OwnerProfile,[string]$HostProfile) {
    $folder="$HostProfile\.ssh"
    if ((Test-Path -LiteralPath "$folder\config") -or !(Test-Path -LiteralPath "$OwnerProfile\.ssh\known_hosts")) { return }
    $entry=@{}
    foreach ($line in & 'C:\Windows\System32\OpenSSH\ssh.exe' -T -G hermes-cloud) {
        $key,$value=$line -split ' ',2
        if ($key -in 'hostname','user','port','hostkeyalias') { $entry[$key]=$value }
    }
    if (!$entry.hostname -or $entry.hostname -eq 'hermes-cloud') { return }
    $null=New-Item -ItemType Directory -Force -Path $folder
    [IO.File]::WriteAllLines("$folder\config",@('Host hermes-cloud') + @($entry.Keys | Sort-Object | ForEach-Object { "    $_ $($entry[$_])" }))
    [IO.File]::Copy("$OwnerProfile\.ssh\known_hosts","$folder\known_hosts",$false)
}

function Move-StandingParts([string]$From,[string]$To) {
    foreach ($name in $EarlierParts) {
        if (Test-Path -LiteralPath "$From\$name") { Move-Item -LiteralPath "$From\$name" -Destination "$To\$name" -ErrorAction Stop }
    }
}

function Assert-StandingRelease([string[]]$Ids,$Config) {
    if ((Get-FileHash -LiteralPath $ProbeNode).Hash -cne $NodePin) { throw 'Unexpected Node runtime' }
    $package=New-SessionReleaseAcl ($Ids + $Config.account)
    foreach ($name in $SourcePins.Keys) { Assert-SessionReleaseObject "$TrialRoot\$name" $package $SourcePins[$name] }
    foreach ($name in $pins.Keys) {
        Assert-SessionReleaseObject "$TrialRoot\release1\guards\$name" $package $pins[$name]
        Assert-SessionReleaseObject "$StandingRoot\$name" (New-TrialAcl $Config.account) $pins[$name]
    }
    Assert-SessionReleaseObject "$TrialRoot\SwitchboardSession.exe" (New-SessionReleaseAcl @($Ids[0],$Config.account)) $ProgramPins['SwitchboardSession.exe']
}

function Install-StandingService([string[]]$Ids,[string]$OwnerSid) {
    Assert-ReaderAdmin
    Assert-ReaderSetup $Ids
    if ($OwnerSid -cnotmatch '\AS-1-5-21(?:-\d+){4}\z') { throw 'Run as the PC owner' }
    if ((Test-Path -LiteralPath $StandingRoot) -or (Test-Path -LiteralPath $EarlierRoot)) { throw 'Already installed. Run Undo first.' }
    if (@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count) { throw 'An answering program is running' }
    $ownerProfile=$env:USERPROFILE
    $ownerLocal=$env:LOCALAPPDATA
    $access=@(Get-StandingAccess $ownerProfile $ownerLocal $env:APPDATA)
    # The owner's own stop files, by full path. The new account would otherwise look in its own empty folders.
    $estop=if ($env:HERMES_ESTOP_PATH) { $env:HERMES_ESTOP_PATH } else { "$ownerLocal\hermes\ESTOP" }
    $pauses=if ($env:HERMES_AGENT_PAUSE_DIR) { $env:HERMES_AGENT_PAUSE_DIR } else { "$ownerLocal\hermes\agent-pauses" }
    foreach ($path in $estop,$pauses) {
        if (!$path.StartsWith("$ownerLocal\hermes\",[StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected stop path' }
    }
    # Check every source before the first change.
    $manifest=Get-StandingManifest $TrialRoot
    foreach ($entry in $manifest.Values) { $null=Read-SessionReleasePin $entry.Source $entry.Hash }
    if ((Get-FileHash -LiteralPath $ProbeNode).Hash -cne $NodePin) { throw 'Unexpected Node runtime' }

    try {
        $made=New-StandingAccount
        $account=$made.Sid
        Set-StandingRights $account
        $hostProfile=Get-StandingProfile $account
        New-StandingFolder $StandingRoot (New-TrialAcl $account -Directory)
        $acl=New-TrialAcl $account
        foreach ($name in $pins.Keys) { New-ReaderFile "$StandingRoot\$name" $acl (Read-SessionReleasePin "$RulesRoot\$name" $pins[$name]) }
        # A stop in force now ends the install here.
        Assert-OwnerStopClear
        foreach ($name in $LibraryPins.Keys) { New-ReaderFile "$StandingRoot\$name" $acl (Read-SessionReleasePin "$PSScriptRoot\$name" $LibraryPins[$name]) }
        New-ReaderFile "$StandingRoot\switchboard-service.ps1" $acl ([IO.File]::ReadAllBytes("$PSScriptRoot\switchboard-service.ps1"))
        New-ReaderFile "$StandingRoot\standing.json" $acl ([Text.Encoding]::UTF8.GetBytes((New-StandingConfig $OwnerSid $account $estop $pauses)))
        $shared=ConvertTo-Json -InputObject $access -Compress
        New-ReaderFile "$StandingRoot\shared-folders.json" $acl ([Text.Encoding]::UTF8.GetBytes($shared))
        New-StandingLinks $ownerProfile $hostProfile @("$ownerLocal\hermes","$ownerProfile\Tools\OpenClaw","$env:APPDATA\OpenClawTray")
        Grant-StandingAccess $account $access $ownerProfile
        Copy-StandingSshEntry $ownerProfile $hostProfile

        New-StandingFolder $EarlierRoot (New-TrialAcl 'S-1-5-18' -Directory)
        Move-StandingParts $TrialRoot $EarlierRoot
        New-ReaderFile "$TrialRoot\SwitchboardDesktop.exe" (New-SessionReleaseAcl @($Ids[0],$account)) ([IO.File]::ReadAllBytes("$EarlierRoot\SwitchboardDesktop.exe"))
        Install-SessionRelease $Ids $account (Get-StandingManifest $EarlierRoot)
        Assert-StandingRelease $Ids (Read-StandingConfig)
        Register-StandingTask (New-StandingTaskPlan $account) $AccountName $made.Password
        Assert-ReaderSetup $Ids
    } catch {
        $reason=$_
        try { Undo-StandingService } catch { throw "Install undo not complete after: $($reason.Exception.Message)" }
        throw $reason
    }
}

# Works after a full or a partial install. Moves files aside and never deletes them.
function Undo-StandingService {
    Stop-StandingService
    # Removing our own task also removes the password that Windows kept for it.
    if (Get-StandingTask) { Unregister-ScheduledTask -TaskPath '\' -TaskName $StandingName -Confirm:$false -ErrorAction Stop }
    $stamp=[DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
    if (Test-Path -LiteralPath $EarlierRoot) {
        $removed="$TrialRoot-standing-$stamp"
        New-StandingFolder $removed (New-TrialAcl 'S-1-5-18' -Directory)
        # Only parts that the earlier release holds were replaced. The rest never moved.
        foreach ($name in $EarlierParts) {
            if (!(Test-Path -LiteralPath "$EarlierRoot\$name")) { continue }
            if (Test-Path -LiteralPath "$TrialRoot\$name") { Move-Item -LiteralPath "$TrialRoot\$name" -Destination "$removed\$name" -ErrorAction Stop }
            Move-Item -LiteralPath "$EarlierRoot\$name" -Destination "$TrialRoot\$name" -ErrorAction Stop
        }
        Move-Item -LiteralPath $EarlierRoot -Destination "$removed\earlier-empty" -ErrorAction Stop
    }
    $account=Get-LocalUser -Name $AccountName -ErrorAction SilentlyContinue
    if ($account -and $account.Description -ceq $AccountTag) {
        if (Test-Path -LiteralPath "$StandingRoot\shared-folders.json") {
            $access=@([IO.File]::ReadAllText("$StandingRoot\shared-folders.json") | ConvertFrom-Json | ForEach-Object { $_ })
            Revoke-StandingAccess $account.SID.Value $access $env:USERPROFILE
        }
        Set-StandingRights $account.SID.Value -Remove
        Disable-LocalUser -SID $account.SID
    }
    if (Test-Path -LiteralPath $StandingRoot) { Move-Item -LiteralPath $StandingRoot -Destination "$TrialRoot-standing-files-$stamp" -ErrorAction Stop }
}

if ($MyInvocation.InvocationName -eq '.') { return }
if ($ServiceAction -eq 'Preview') {
    'Preview only. Install: creates a standard Windows account for answering, gives it read access to the Hermes and OpenClaw programs and logins,'
    'and installs the reviewed release for it. The earlier release is moved aside. Nothing starts.'
    'Start: turns everyday answering on. Stop: turns it off. Undo: stops, puts the earlier release back and disables the account.'
    return
}
# A stop turns both tasks off before a changed file or a bad setting can fail. It uses Windows' own scheduler only.
if ($ServiceAction -in 'Stop','Undo') {
    foreach ($name in 'Estate_Switchboard_Standing_Host','Estate_Switchboard_Reader_Host') {
        try { $scheduler=New-Object -ComObject Schedule.Service; $scheduler.Connect(); $scheduler.GetFolder('\').GetTask($name).Enabled=$false }
        catch { }
    }
}
$held=@()
try {
    foreach ($name in $LibraryPins.Keys) {
        $file="$PSScriptRoot\$name"
        $held+=[IO.File]::Open($file,'Open','Read','Read')
        if ((Get-FileHash -LiteralPath $file).Hash -cne $LibraryPins[$name]) { throw 'Unreviewed dependency' }
        . $file
    }
    # The stop check in the owner library runs the guards from here.
    $target=$StandingRoot
    $EarlierRoot="$TrialRoot-before-standing"
    if ($ServiceAction -eq 'Answer') {
        if ($PSScriptRoot -ine $StandingRoot) { throw 'Answer runs only from the installed copy' }
        Invoke-StandingDesktop (Read-StandingConfig)
        return
    }
    Assert-ReaderAdmin
    $ids=@(Get-TrialSids)
    $me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if ($ServiceAction -eq 'Install') { Install-StandingService $ids $me; 'Installed. Everyday answering is off.' }
    elseif ($ServiceAction -eq 'Start') {
        $config=Read-StandingConfig
        Assert-StandingRelease $ids $config
        Start-StandingService $ids $config $me
        'Everyday answering is on.'
    }
    elseif ($ServiceAction -eq 'Stop') { Stop-StandingService; 'Everyday answering is off.' }
    else { Undo-StandingService; 'Undone. The earlier release is back and the account is disabled.' }
} finally { foreach ($holder in $held) { $holder.Dispose() } }
