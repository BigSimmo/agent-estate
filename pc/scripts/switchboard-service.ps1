# The everyday Switchboard host. Run from a reviewed checkout in an administrator window, as the PC's owner.
# Install creates the separate Windows account and its copy of the release. Start and Stop turn answering on and off.
# SignIn and Pair give the account its own Hermes and OpenClaw logins, so it never uses the owner's.
# Undo puts the earlier release back. ClearHold sets aside the record of an answer whose end the gateway can't confirm.
# NewKey replaces the key this PC answers with, and RestoreKey puts the last one back. Both need answering off.
# Update swaps in this version's changed answering files, and RestoreUpdate puts the earlier ones back. Both need answering off.
# GrokSignIn gives the account its own Grok login, so Grok Bot answers on the owner's Grok plan. It needs answering off.
# AntigravitySignIn puts a locked copy of the Antigravity program in place and gives the account its own Antigravity login.
# ClaudeSignIn does the same for the Claude program and the owner's Claude plan.
# Nothing here reads a key of the owner's, or deletes a file other than what a cut-off sign-in left.
[CmdletBinding()]
param([ValidateSet('Preview','Install','Start','Stop','Undo','ClearHold','SignIn','Pair','NewKey','RestoreKey','Update','RestoreUpdate','GrokSignIn','AntigravitySignIn','ClaudeSignIn','Answer')][string]$ServiceAction='Preview',
    # NewKey only: a new file for the key's fingerprint, which merge-verifiers.mjs needs.
    [string]$Record,
    # AntigravitySignIn and ClaudeSignIn only: the program to copy. Only the exact versions below are accepted.
    [string]$Program)
$ErrorActionPreference='Stop'
$AccountName='SwitchboardHost'
$AccountTag='Everyday Switchboard answering account v1'
$LibraryPins=[ordered]@{
    # BEGIN LIBRARY PINS
    'switchboard-isolation.ps1'='4240943160D4833D86B6C359BDAEFA29376E28A659677C5F798ED87573F7BA6F'
    'switchboard-store.ps1'='2C4930E6399FC9B17C1D287AE385D49B25E7A7C563B9D4B0B13AE7961F04B84A'
    'switchboard-owner.ps1'='548B06129709A10F60AEC81ED5446E8D33574D47E25114C89477A4427A9B6FF1'
    'switchboard-release.ps1'='C0E14BA3B9F24D5F4B9F0A418AB864185763779A6B1822CA1428E1FF0D4EB604'
    'switchboard-trial-tasks.ps1'='D1DAD0EDA9981A85F804459D4C12D3704260D44EDB268E28EBD22EC122AFE898'
    'switchboard-desktop-trial.ps1'='D0FEEEF3C88B25AE8D049A03C76E7CBF93EFBC0847BF02678C631D0478F086FC'
    'switchboard-standing.ps1'='649B8F03ACFC405E57542C5F498038FF9E5722B1D41A0D37AFA8B8E7F7B53161'
    # END LIBRARY PINS
}
# Loaded only to change a key or the answering files.
$KeyPins=[ordered]@{
    # BEGIN KEY PINS
    'switchboard-provision.ps1'='B3E83D1588E844B2DF930508B01EDD4D2D05A10FFFC774CAE89C1A1743C79880'
    'switchboard-key.ps1'='8F42FE78C2E2FE8EB32E444B41EEEEBE2C820B05A5EAB552C8A6A93AF7E6FB4C'
    'switchboard-update.ps1'='D2D1D08EBCA3D40C35E160106BDD0ECD206A8B49431A712C5AD19242092D7D0A'
    # END KEY PINS
}
$OpPin='09626037AF4AAA71703185447E111DC69761AA863E52EAAFC3E0B6238F9FD1F0'
# Shared rules at ai-rules 249d1097. Update these together with the PC's copy.
$pins=@{
    'hardstops.mjs'='BBB5249F81E7FCF8081DAF8E0556F66823047C800A11672CCE1541175032A7E0'
    'protect-ward-flow.mjs'='71BD8380E1E1CF2F4CC5AF36A04E52EF6E5704F6C2E2A107F17396517CFAC155'
    'save-before-delete.mjs'='B20A56A001FC1D3D07125A68F227202AEA4AE23EF7957237AE07BE4E33E84DBE'
}
# The next shared rules, ai-rules bca4d0a6. Their stop checks are the same. Start and Update accept them beside the
# locked copies of the version above; Install doesn't, because they need two more files.
$laterPins=@{
    'hardstops.mjs'='1390945B80BFBEB04B4070A70D7C41890B68253345B02716584E3B9283A9C9D2'
    'protect-ward-flow.mjs'='A02F0D3A5827C83551A6FE5949E148F1D10C2918912B4BB1ED16036CD12E46C7'
    'save-before-delete.mjs'='A0A0A78BC87DC7017B600C95E23DDAA274E6ECF5C17B97BC2364C12AE44109CD'
}
$SourcePins=[ordered]@{
    # BEGIN SOURCE PINS
    'release1\vm\switchboard\agents.mjs'='58FF7C63CD8743223E671A9BEFCEEAC84339EFFFFB1CE580C462C4472A945A0C'
    'release1\vm\switchboard\pc-session.mjs'='06BA1F6A1A3B12BC9C077531A12A174FE482DBD0AF3AC777D8D31EDD2FA8ABD2'
    'release1\vm\switchboard\pc-line.mjs'='9EFE4E462837CEEEB3694A5C214A40FC57C54BFEE41F8BBB37E42CA83BFC8FBB'
    'release1\vm\switchboard\pc-pipe.mjs'='907C0468DB4CEF33B60D93077FA9561548E79BE98ED998072B94CF8F0D0F1A24'
    'release1\vm\switchboard\host.mjs'='2264F25A6BD11917D6740930CB846E0C8A120A92DF8283D9A0CBBB6790180661'
    'release1\vm\switchboard\openclaw-answer.mjs'='CC18494C9C63D892137AC062635ABCDB0418D97492040A19CDDAD44C6C0610D0'
    'release1\vm\switchboard\hermes-answer.py'='5D5C4D5A6B2C7E36381C0421839D6B4B61EF4F5852855A0F79940FCECBDD29E2'
    'release1\vm\switchboard\hermes-cloud-ssh.mjs'='C5EF0146E1EF8693D6F2DC6A5D0EC9504CB1CAEC3BEA284E1E519BE6A3E25C3F'
    'release1\vm\switchboard\hermes-cloud-answer.py'='0739BF4CBD0FB9262CA9CECF79AACDCFB5A45CDBED916D6426F64253724E8241'
    'release1\vm\switchboard\api-answer.mjs'='07099F7C8AD55418B1C9BE3E56478041FCA3FE2593B7D34A5064F3991044A742'
    'release1\vm\switchboard\pc-send.mjs'='C8E9AB00535F3709289F37D930DC97F64C9B162364C3CA06ECB9E6CE265E3205'
    'release1\vm\switchboard\trial-sender.mjs'='2555934C25ED1F04556A5145227FE952AB561F9FD7E76D6C8CBB2AEB5E3DBE4B'
    'release1\vm\switchboard\trial.mjs'='7723246461D21A9730D0391FA61A23A841CB68EBD83A362D01DE375CD14EFF4A'
    'release1\pc\worker\vendor\patient-filter.mjs'='1E93FAE3B163D05A17BFFD72A5E9CAFAA2C7D813D2D00731627495A441495B29'
    'release1\pc\worker\vendor\sensitive-patterns.json'='239560081FA3505E54B12ED05B603EE0D8E4618177E355D00F5FCD8538ECB6AA'
    'release1\vm\switchboard\openclaw-line.mjs'='5D3205ADE298CEFC78D9BF4879555DFC5082C8113BCD29339A47055B6624F0FD'
    'release1\vm\switchboard\openclaw-pair.mjs'='FDCD09FEE8CF03A3E3045393451E8FAAE928482E08C37A5CD28055F0C3081F04'
    'release1\vm\switchboard\hermes-signin.mjs'='999E43F6E8D62114E244209E9FB4D04F6DB3AFE1DC1C2E28D582042EA1810BDE'
    'release1\vm\switchboard\agy-answer.mjs'='07562BC88F6E1A9BA3D96C3C71D9753524552329645EE0DEC36CA2AEF92F2705'
    'release1\vm\switchboard\agy-signin.mjs'='CBFB57CFE168DE9906A0C91D25C8EBA8F9E02A76B4CEDCC11084721869DA1CC7'
    'release1\vm\switchboard\claude-answer.mjs'='040366E865851FD540D2209CF7696A92ED237495794DA1F64DD3F947B97FF65B'
    'release1\vm\switchboard\claude-signin.mjs'='B10D95538483D3C7B5EFA72AF3F3268FC9A95D3AEA21CD605CB8A3DBEB0BD94A'
    # END SOURCE PINS
}
$ProgramPins=@{
    'SwitchboardSession.exe'='0C5B184F0C2A47A319F05E493B164C9356D22542E65B3B2442ECBF5D2C82DD8C'
    'SwitchboardSend.exe'='AADC85DDC2F37B5BC0A7E533E4B65D00E10A5C741E79E144364B566A5FF01E07'
}
# Antigravity 1.6.4, signed by Google, and Claude Code 2.1.358, signed by Anthropic, both for Windows. Their no-tools
# settings were tested in these versions only.
$StandingPrograms=[ordered]@{
    Antigravity=@{Folder='antigravity';File='agy.exe';Login='antigravity-oauth-token-unified';SignIn='agy-signin.mjs'
        Pin='A96005A611213C9136A0D54C3B842076C2EE93EE7FD40455E24BD84DA1203018'}
    Claude=@{Folder='claude';File='claude.exe';Login='claude-login';SignIn='claude-signin.mjs'
        Pin='3AA9DA6362BA934B2FD096415918AAB8281AA8C9D0FD03341477DE9FBFAF5454'}
}
$NodePin='3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237'
$RulesRoot='C:\Users\joshs\ai-rules'
$StandingTasks='Estate_Switchboard_Reader_Host','Estate_Switchboard_Standing_Host' # The relay first.
$StandingSession='C:\Program Files\SwitchboardTrial\SwitchboardSession.exe'
$EarlierParts='SwitchboardDesktop.exe','SwitchboardSession.exe','SwitchboardSend.exe','SwitchboardSendV2.exe','SwitchboardGuard.exe','pc-send-checked.mjs','release1'

# --- The stop itself. It uses only Windows, so a missing or changed file elsewhere can't prevent it. ---

function Get-StandingScheduler {
    $scheduler=New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $scheduler.GetFolder('\')
}

function Get-StandingNamedTask($Folder,[string]$Name) {
    @($Folder.GetTasks(1)) | Where-Object { $_.Name -ceq $Name } # 1 includes hidden tasks.
}

function Get-StandingProcess {
    Get-CimInstance Win32_Process -Filter "Name='SwitchboardSession.exe' OR Name='powershell.exe'" -ErrorAction Stop | Where-Object {
        $line="$($_.CommandLine)".TrimEnd()
        if ($_.Name -eq 'powershell.exe') { $line.Contains('\SwitchboardTrial\standing\switchboard-service.ps1') -and $line.EndsWith(' -ServiceAction Answer') }
        else { $_.ExecutablePath -ieq $StandingSession -and $line.EndsWith(' desktop',[StringComparison]::Ordinal) }
    }
}

# Off, and nothing left that could still start. The process list alone misses the pause between two sessions.
function Assert-StandingIdle {
    $folder=Get-StandingScheduler
    foreach ($name in $StandingTasks) {
        $task=Get-StandingNamedTask $folder $name
        if ($task -and ($task.Enabled -or @($task.GetInstances(0)).Count)) { throw 'Stop everyday answering first' }
    }
    if (@(Get-StandingProcess).Count) { throw 'Stop everyday answering first' }
}

# A renewal still under way would write the earlier login over a new one.
function Assert-StandingHermesIdle {
    Assert-StandingIdle
    if (@(Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction Stop | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$StandingRoot\hermes\",[StringComparison]::OrdinalIgnoreCase) }).Count) { throw 'An answer is still ending. Try again in a minute' }
}

# The installed copies are checked separately. This decides only which of the owner's own rules $pins must match.
function Use-LaterRules {
    if (!@($laterPins.Keys | Where-Object { (Get-FileHash -LiteralPath "$RulesRoot\$_").Hash -cne $laterPins[$_] }).Count) {
        foreach ($name in $laterPins.Keys) { $pins[$name]=$laterPins[$name] }
    }
}

function Wait-StandingEnd([scriptblock]$Running,[int]$Seconds) {
    $clock=[Diagnostics.Stopwatch]::StartNew()
    while (@(& $Running).Count) {
        if ($clock.Elapsed.TotalSeconds -ge $Seconds) { return $false }
        Start-Sleep -Milliseconds 500
    }
    $true
}

function Disable-StandingByName {
    $folder=Get-StandingScheduler
    foreach ($name in $StandingTasks) {
        $task=Get-StandingNamedTask $folder $name
        if (!$task) { continue }
        $task.Enabled=$false
        if ((Get-StandingNamedTask $folder $name).Enabled) { throw "$name is still on" }
    }
}

# Turns both tasks off, ends every running copy and checks that each has gone. Returns what it could not confirm.
function Stop-StandingByName {
    try { Disable-StandingByName } catch { "not turned off: $($_.Exception.Message)" }
    try {
        $folder=Get-StandingScheduler
        foreach ($name in $StandingTasks) {
            # The relay ends first. Its closed line lets the answering half end its own run. The supervisor waits at
            # least 15 seconds between sessions, so it can't have started another one before it is ended here.
            if ($name -eq $StandingTasks[1]) { $null=Wait-StandingEnd { Get-StandingProcess | Where-Object Name -EQ 'SwitchboardSession.exe' } 14 }
            $task=Get-StandingNamedTask $folder $name
            if (!$task) { continue }
            try { $task.Stop(0) } catch { } # Whether it worked is checked next.
            if (!(Wait-StandingEnd { @($task.GetInstances(0)) } 20)) { "$name is still running" }
        }
        $left=@(Get-StandingProcess)
        foreach ($item in $left) { Stop-Process -Id $item.ProcessId -Force -ErrorAction SilentlyContinue }
        if (!(Wait-StandingEnd { Get-StandingProcess } 20)) { 'an answering program is still running' }
        if (@($left | Where-Object Name -EQ 'SwitchboardSession.exe').Count) { $StandingForced }
    } catch { "not confirmed stopped: $($_.Exception.Message)" }
}
$StandingForced='Forced desktop stop. Remote cancellation unconfirmed.'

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

# What the account may read of the owner's: the stop and pause files, and nothing else. In the Hermes folder it can see
# file names, so a new stop file is noticed, but can't open them. A stop file that it can't open counts as a stop.
function Get-StandingAccess([string]$OwnerProfile,[string]$OwnerLocal) {
    $hermes="$OwnerLocal\hermes"
    $list=@(
        [pscustomobject]@{Path=$hermes;Kind='Names'}
        foreach ($name in 'scripts\state','agent-pauses') { [pscustomobject]@{Path="$hermes\$name";Kind='Tree'} }
    )
    foreach ($entry in $list) {
        if ([IO.Path]::GetFullPath($entry.Path) -cne $entry.Path -or
            !$entry.Path.StartsWith("$OwnerProfile\",[StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected shared folder' }
        if (!(Test-Path -LiteralPath $entry.Path -PathType Container)) { throw "Missing folder: $($entry.Path)" }
        Assert-TrialPath $entry.Path
    }
    foreach ($name in 'stop-all-agents.json','timed_resume.json') {
        if (Test-Path -LiteralPath "$hermes\$name") { throw 'The Hermes folder holds a stop record in an old place. Nothing was installed.' }
    }
    $list
}

# Hermes' own program, its packages and its Python, copied to where only an administrator can change them. The account
# runs this copy, so nothing that the owner's agents can edit ever runs as it. An update to Hermes needs a new install.
function Get-StandingHermesSource([string]$OwnerLocal) {
    $app="$OwnerLocal\hermes\hermes-agent"
    $config=@(Get-Content -LiteralPath "$app\venv\pyvenv.cfg") -match '^\s*home\s*='
    if ($config.Count -ne 1) { throw 'Unknown Python folder' }
    $python=($config[0] -split '=',2)[1].Trim().TrimEnd('\')
    $item=Get-Item -Force -LiteralPath $python
    if ($item.LinkType) { $python=@($item.Target)[0].TrimEnd('\') }
    $source=[ordered]@{app=$app;packages="$app\venv\Lib\site-packages";python=$python}
    foreach ($file in "$app\run_agent.py","$python\python.exe") { if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing: $file" } }
    if (!(Test-Path -LiteralPath $source.packages -PathType Container)) { throw 'Missing Hermes packages' }
    $source
}

function Copy-StandingHermes($Source,[string]$Sid) {
    $root="$StandingRoot\hermes"
    New-StandingFolder $root (New-TrialAcl $Sid -Directory)
    Invoke-StandingIcacls @($root,'/inheritance:r','/grant:r','*S-1-5-18:(OI)(CI)(F)','*S-1-5-32-544:(OI)(CI)(F)',"*${Sid}:(OI)(CI)(RX)")
    foreach ($name in $Source.Keys) {
        # Links are skipped, and so are settings and logins that might sit beside the program.
        $null=& 'C:\Windows\System32\robocopy.exe' $Source[$name] "$root\$name" /E /XJ /COPY:DT /DCOPY:T /R:2 /W:1 /MT:8 /NFL /NDL /NP /NJH `
            /XD "$($Source.app)\venv" "$($Source.app)\.venv" "$($Source.app)\.git" node_modules /XF '.env*' auth.json auth.lock
        if ($LASTEXITCODE -ge 8) { throw "Hermes' $name was not copied" }
    }
    Invoke-StandingIcacls @($root,'/setowner','*S-1-5-32-544','/T','/C','/Q')
    Assert-StandingHermes $Sid
}

# The top folder's access covers everything inside it. A copied file can't bring its own.
function Assert-StandingHermes([string]$Sid) {
    $root="$StandingRoot\hermes"
    foreach ($path in $root,"$root\python","$root\python\python.exe","$root\app\run_agent.py","$root\packages") {
        Assert-TrialPath $path
        $acl=Get-Acl -LiteralPath $path
        $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne 'S-1-5-32-544') { throw "Unexpected owner: $path" }
        foreach ($rule in $rules) {
            $who=$rule.IdentityReference.Value
            if ($who -in 'S-1-5-18','S-1-5-32-544') { continue }
            if ($who -cne $Sid -or $rule.AccessControlType -ne 'Allow' -or
                $rule.FileSystemRights -band -bnot [int][Security.AccessControl.FileSystemRights]'ReadAndExecute, Synchronize') { throw "Unexpected access: $path" }
        }
    }
}

# The copy is locked, so neither the owner's updates nor another program can change what this service runs.
function Add-StandingProgram([string]$Name,[string]$Source,[string]$Sid) {
    $part=$StandingPrograms[$Name]
    $folder="$StandingRoot\$($part.Folder)"
    $target="$folder\$($part.File)"
    $acl=New-TrialAcl $Sid
    if (!(Test-Path -LiteralPath $folder)) { New-StandingFolder $folder (New-TrialAcl $Sid -Directory) }
    Assert-SessionReleaseObject $folder (New-TrialAcl $Sid -Directory) -Directory
    if (!(Test-Path -LiteralPath $target)) {
        if (!$Source) { throw "Give the $Name program to copy: -Program <file>" }
        $from=[IO.File]::Open($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Source),'Open','Read','Read')
        try {
            if ((Get-FileHash -InputStream $from).Hash -cne $part.Pin) { throw "That is not the tested version of $Name" }
            $from.Position=0
            $copy="$target.part-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff'))"
            $to=[IO.FileStream]::new($copy,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::Write,[IO.FileShare]::None,1MB,[IO.FileOptions]::None,$acl)
            try { $from.CopyTo($to,1MB) } finally { $to.Dispose() }
        } finally { $from.Dispose() }
        # It gets its real name only once it is whole.
        Assert-SessionReleaseObject $copy $acl $part.Pin
        [IO.File]::Move($copy,$target)
    }
    Assert-SessionReleaseObject $target $acl $part.Pin
}

# A sign-in that was cut off can leave a login in its own folder, which only administrators can open.
function Clear-StandingSignIn {
    foreach ($part in $StandingPrograms.Values) {
        $folder="$StandingRoot\$($part.Folder)"
        if (!(Test-Path -LiteralPath $folder)) { continue }
        Get-ChildItem -Directory -Force -LiteralPath $folder | Where-Object { $_.Name -like 'sign-in-*' } | Remove-Item -Recurse -Force -ErrorAction Stop
    }
}

# The login sits beside the locked program, where only administrators can write and only this account can also read.
# Nothing is written into the account's own profile, where it could redirect a folder.
function Add-StandingProgramLogin([string]$Name,[string]$Sid) {
    $part=$StandingPrograms[$Name]
    $folder="$StandingRoot\$($part.Folder)"
    Assert-LoginRelease $Sid
    $file="$folder\$($part.Login)"
    $acl=New-TrialAcl $Sid
    Clear-StandingSignIn
    try {
        $made="$folder\sign-in-new\$($part.Login)"
        New-StandingFolder "$folder\sign-in-new" (New-TrialAcl 'S-1-5-18' -Directory)
        & $ProbeNode --no-addons "$TrialRoot\release1\vm\switchboard\$($part.SignIn)" $made "$folder\$($part.File)"
        if ($LASTEXITCODE) { throw 'No login was made' }
        [IO.File]::SetAccessControl($made,$acl)
        Assert-SessionReleaseObject $made $acl
        # One step, and only once it is ready to use, so an earlier login works until then.
        if (Test-Path -LiteralPath $file) { [IO.File]::Replace($made,$file,[NullString]::Value) } else { [IO.File]::Move($made,$file) }
        Assert-SessionReleaseObject $file $acl
    } finally { Clear-StandingSignIn }
}

function Assert-LoginRelease([string]$Sid) {
    foreach ($file in $SourcePins.Keys) { Assert-SessionReleaseObject "$TrialRoot\$file" (New-SessionReleaseAcl (@(Get-TrialSids) + $Sid)) $SourcePins[$file] }
    if ((Get-FileHash -LiteralPath $ProbeNode).Hash -cne $NodePin) { throw 'Unexpected Node runtime' }
}

# Runs one reviewed file from the installed release and gives the account the login that it writes. The account's own
# programs are never run as administrator. The login goes only into the account's profile.
function Add-StandingLogin([string]$Script,[string]$Name,[string]$Text,[string[]]$More=@()) {
    $config=Read-StandingConfig
    $release="$TrialRoot\release1\vm\switchboard"
    Assert-LoginRelease $config.account
    $file="$(Get-StandingProfile $config.account)\AppData\Local\$Name"
    $folder=[IO.Path]::GetDirectoryName($file)
    $null=New-Item -ItemType Directory -Force -Path $folder
    Assert-TrialPath $folder
    Invoke-StandingIcacls @($folder,'/setowner','*S-1-5-32-544')
    if ($Text) { $Text | & $ProbeNode --no-addons "$release\$Script" $file @More } else { & $ProbeNode --no-addons "$release\$Script" $file @More }
    if ($LASTEXITCODE) { throw 'No login was made' }
    Invoke-StandingIcacls @($file,'/reset')
    Invoke-StandingIcacls @($file,'/setowner','*S-1-5-32-544')
}

# The programs that a connection to this PC's own OpenClaw port could reach. Another address can't take that connection.
function Get-RelayHolder {
    Get-NetTCPConnection -State Listen -LocalPort 18889 -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -in '127.0.0.1','0.0.0.0','::' } |
        ForEach-Object { [int]$_.OwningProcess } | Sort-Object -Unique
}

# The relay is the owner's own program. This service neither installs nor starts it, so it is known only by what it does:
# it alone holds the port, in the owner's account, where the code was made, or as Windows itself. The pairing step then
# checks that this same process is at the far end of each connection before it sends anything.
# The caller keeps the returned process open until pairing ends, so Windows can't give its number to another program.
function Assert-Relay([string]$Owner) {
    $holders=@(Get-RelayHolder)
    if (!$holders.Count) { throw 'The line to OpenClaw is not open' }
    if ($holders.Count -ne 1) { throw 'More than one program holds the line to OpenClaw' }
    $relay=[Diagnostics.Process]::GetProcessById($holders[0])
    try {
        # PowerShell hides a failure to open the process and gives nothing.
        if ($null -eq $relay.Handle) { throw 'The program that holds the line to OpenClaw could not be checked' }
        $found=Get-CimInstance Win32_Process -Filter "ProcessId=$($holders[0])" -ErrorAction Stop
        $sid=if ($found) { (Invoke-CimMethod -InputObject $found -MethodName GetOwnerSid -ErrorAction Stop).Sid }
        if (!$sid) { throw 'The program that holds the line to OpenClaw could not be checked' }
        if ($sid -notin $Owner,'S-1-5-18') { throw 'Another account holds the line to OpenClaw' }
        # The number was read before the process was opened, so read it once more.
        if ("$(Get-RelayHolder)" -cne "$($holders[0])") { throw 'The line to OpenClaw has just changed hands. Try again' }
        $relay
    } catch { $relay.Dispose(); throw }
}

# What is left to cancel by hand after an undo. A removed device or a signed-out login stops working at once.
function Get-StandingLoginNotes([string]$Sid) {
    $local="$(Get-StandingProfile $Sid)\AppData\Local"
    if (Test-Path -LiteralPath "$local\hermes\auth.json") { 'Hermes: this service has its own ChatGPT login. To cancel it, sign that device out in ChatGPT''s security settings.' }
    if (Test-Path -LiteralPath "$local\hermes-grok\auth.json") { 'Grok: this service has its own Grok login. To cancel it, remove Hermes or Grok CLI from the connected apps in your xAI account.' }
    if (Test-Path -LiteralPath "$StandingRoot\claude\claude-login") { 'Claude: this service has its own Claude login, which lasts a year. To cancel it, remove it under Claude Code in your Claude account settings.' }
    if (Test-Path -LiteralPath "$StandingRoot\antigravity\antigravity-oauth-token-unified") { 'Antigravity: this service has its own Antigravity login. To cancel it, remove Antigravity from the connected apps in your Google account. That may also sign out your own Antigravity.' }
    if (Test-Path -LiteralPath "$local\switchboard\openclaw-device.json") {
        "OpenClaw: to cancel this service's login, run this at the gateway: openclaw devices remove $(([IO.File]::ReadAllText("$local\switchboard\openclaw-device.json") | ConvertFrom-Json).id)"
    }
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
        Invoke-StandingIcacls @($entry.Path,'/grant',$(if ($entry.Kind -eq 'Tree') { "*${Sid}:(OI)(CI)(RX)" } else { "*${Sid}:(RX)" }))
    }
}

function Revoke-StandingAccess([string]$Sid,$Access,[string]$OwnerProfile) {
    foreach ($entry in $Access) { Invoke-StandingIcacls @($entry.Path,'/remove',"*$Sid") }
    foreach ($path in Get-StandingParents $Access $OwnerProfile) { Invoke-StandingIcacls @($path,'/remove',"*$Sid") }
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
    Assert-StandingHermes $Config.account
    foreach ($part in $StandingPrograms.Values) {
        $file="$StandingRoot\$($part.Folder)\$($part.File)"
        if (Test-Path -LiteralPath $file) { Assert-SessionReleaseObject $file (New-TrialAcl $Config.account) $part.Pin }
    }
}

function Install-StandingService([string[]]$Ids,[string]$OwnerSid) {
    Assert-ReaderAdmin
    Assert-ReaderSetup $Ids
    if ($OwnerSid -cnotmatch '\AS-1-5-21(?:-\d+){4}\z') { throw 'Run as the PC owner' }
    if ((Test-Path -LiteralPath $StandingRoot) -or (Test-Path -LiteralPath $EarlierRoot)) { throw 'Already installed. Run Undo first.' }
    if (@(Get-TrialDesktopProcess 'SwitchboardSession.exe' ' desktop').Count) { throw 'An answering program is running' }
    $ownerProfile=$env:USERPROFILE
    $ownerLocal=$env:LOCALAPPDATA
    $access=@(Get-StandingAccess $ownerProfile $ownerLocal)
    $hermes=Get-StandingHermesSource $ownerLocal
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
        Grant-StandingAccess $account $access $ownerProfile
        Copy-StandingSshEntry $ownerProfile $hostProfile
        Copy-StandingHermes $hermes $account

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

# For an answer whose end the gateway can't confirm, or a damaged record. Only the owner decides, with answering off.
# The record is set aside, not deleted. Nothing clears one by waiting.
function Clear-StandingHold {
    if (@(Get-StandingProcess).Count) { throw 'Stop everyday answering first' }
    foreach ($name in $StandingTasks) { if ((Get-StandingNamedTask (Get-StandingScheduler) $name).Enabled) { throw 'Stop everyday answering first' } }
    $hold="$(Get-StandingProfile (Read-StandingConfig).account)\AppData\Local\switchboard\openclaw-run.json"
    if (!(Test-Path -LiteralPath $hold)) { return 'No answer is held.' }
    Assert-TrialPath $hold
    Move-Item -LiteralPath $hold -Destination "$hold.cleared-$([DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss'))" -ErrorAction Stop
    'The held answer is set aside. Start will work again.'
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
        Get-StandingLoginNotes $account.SID.Value
    }
    if (Test-Path -LiteralPath $StandingRoot) { Move-Item -LiteralPath $StandingRoot -Destination "$TrialRoot-standing-files-$stamp" -ErrorAction Stop }
}

if ($MyInvocation.InvocationName -eq '.') { return }
if ($ServiceAction -eq 'Preview') {
    'Preview only. Install: creates a standard Windows account for answering. Of yours, it can read only the stop and pause files.'
    'Copies the Hermes program to a locked folder for it and installs the reviewed release. The earlier release is moved aside. Nothing starts.'
    'SignIn: gives the account its own Hermes login. Pair: gives it its own OpenClaw login, which can only ask and stop its own questions.'
    'Start: turns everyday answering on. Stop: turns it off. Undo: stops, puts the earlier release back and disables the account.'
    'NewKey: with answering off, makes a new key for this PC in its own 1Password vault. RestoreKey puts the last one back.'
    'Update: with answering off, swaps in the answering files that changed. RestoreUpdate puts the earlier ones back.'
    'GrokSignIn: with answering off, gives the account its own Grok login, for Grok Bot''s answers on your Grok plan. It needs no key.'
    'AntigravitySignIn: copies the Antigravity program to a locked folder and gives the account its own Antigravity login. It needs no key.'
    'ClaudeSignIn: copies the Claude program to a locked folder and gives the account its own year-long login to your Claude plan. It needs no key.'
    'ClearHold: with answering off, sets aside the record of an answer whose end the gateway cannot confirm.'
    return
}
$held=@()
$unsure=@()
$lock=$null
$mine=$false
try {
    if ($ServiceAction -ne 'Answer') {
        # Off by name before anything that could fail or wait, including a start that is still in progress.
        if ($ServiceAction -in 'Stop','Undo') { try { Disable-StandingByName } catch { } }
        # Held until this script ends, so nothing can be turned back on part way through.
        $lock=[Threading.Mutex]::new($false,'Global\SwitchboardStandingChange')
        try { $mine=$lock.WaitOne($(if ($ServiceAction -in 'Stop','Undo') { 120000 } else { 0 })) } catch [Threading.AbandonedMutexException] { $mine=$true }
        if ($ServiceAction -in 'Stop','Undo') { $unsure=@(Stop-StandingByName) }
        if (!$mine) { throw 'Another change to everyday answering is running' }
    }
    $libraries=@{}
    $order=@($LibraryPins.Keys)
    foreach ($name in $order) { $libraries[$name]=$LibraryPins[$name] }
    $changes='NewKey','RestoreKey','Update','RestoreUpdate'
    if ($ServiceAction -in $changes) { foreach ($name in $KeyPins.Keys) { $order+=$name; $libraries[$name]=$KeyPins[$name] } }
    foreach ($name in $order) {
        $file="$PSScriptRoot\$name"
        $held+=[IO.File]::Open($file,'Open','Read','Read')
        if ((Get-FileHash -LiteralPath $file).Hash -cne $libraries[$name]) { throw 'Unreviewed dependency' }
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
    if ($ServiceAction -in $changes) {
        # The same stop and pause files that the installed service watches, even if this window belongs to another administrator.
        $config=Read-StandingConfig
        if ($me -cne $config.owner) { throw 'Only the owner changes the standing host' }
        $env:HERMES_ESTOP_PATH=$config.estop
        $env:HERMES_AGENT_PAUSE_DIR=$config.pauses
    }
    if ($ServiceAction -eq 'Install') { Install-StandingService $ids $me; 'Installed. Everyday answering is off.' }
    elseif ($ServiceAction -eq 'Start') {
        $config=Read-StandingConfig
        Assert-StandingRelease $ids $config
        Clear-StandingSignIn
        Use-LaterRules
        Start-StandingService $ids $config $me
        'Everyday answering is on.'
    }
    elseif ($ServiceAction -in 'NewKey','RestoreKey') {
        Add-Type -AssemblyName System.Security,System.Web.Extensions -ErrorAction Stop
        Use-LaterRules
        Assert-KeyStep $ids
        $openOp={
            $op="$TrialRoot\cli-v3\op.exe"
            Assert-TrialPath $op
            $script:held+=[IO.File]::Open($op,'Open','Read','Read')
            if ((Get-FileHash -LiteralPath $op).Hash -cne $OpPin) { throw 'Unexpected 1Password program' }
            $op
        }
        if ($ServiceAction -eq 'RestoreKey') { Restore-StandingReader $openOp $ids }
        else {
            if (!$Record) { throw 'Give a new file for the record: -Record <file>' }
            $recordPath=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Record)
            if (Test-Path -LiteralPath $recordPath) { throw 'Give a new file for the record: -Record <file>' }
            if ((Test-Path -LiteralPath (Get-KeyNote)) -or !(Test-Path -LiteralPath "$TrialRoot\reader-0.bin")) { throw 'An earlier change was cut off. Run RestoreKey first' }
            $new=New-StandingKey (& $openOp) $ids
            $kept=Set-StandingReader $new $ids $recordPath
            "The new key is in place and lasts $KeyDays days. Give the exchange $recordPath before Start. The last key is kept: $kept"
        }
    }
    elseif ($ServiceAction -in 'Update','RestoreUpdate') {
        Use-LaterRules
        Update-StandingRelease $ids $config -Back:($ServiceAction -eq 'RestoreUpdate')
        if ($ServiceAction -eq 'Update') { 'The new answering files are in place. Start will use them.' }
        else { 'The earlier answering files are back. Start them with the earlier version of this script.' }
    }
    elseif ($ServiceAction -eq 'ClearHold') { Clear-StandingHold }
    elseif ($ServiceAction -eq 'SignIn') { Add-StandingLogin 'hermes-signin.mjs' 'hermes\auth.json'; 'Hermes is signed in for this account.' }
    elseif ($ServiceAction -eq 'GrokSignIn') { Assert-StandingHermesIdle; Add-StandingLogin 'hermes-signin.mjs' 'hermes-grok\auth.json' -More 'grok'; 'Grok is signed in for this account.' }
    elseif ($ServiceAction -in 'AntigravitySignIn','ClaudeSignIn') {
        $name=$ServiceAction -replace 'SignIn$'
        $account=(Read-StandingConfig).account
        Add-StandingProgram $name $Program $account
        Add-StandingProgramLogin $name $account
        "$name is signed in for this account."
    }
    elseif ($ServiceAction -eq 'Pair') {
        # From "openclaw qr --limited --setup-code-only" at the gateway. It works once, for ten minutes.
        Write-Host 'Paste the one-time OpenClaw code, then press Enter:'
        $code="$([Console]::In.ReadLine())".Trim()
        if ($code -cnotmatch '\A[A-Za-z0-9_-]{40,4000}\z') { throw 'That is not a pairing code' }
        $relay=Assert-Relay (Read-StandingConfig).owner
        try {
            Write-Host "Line to OpenClaw: $($relay.ProcessName)"
            # The gateway's owner may have to approve the device first. The last line is the device's name. It is kept
            # until the login also has its owner and access.
            $device=$null
            Add-StandingLogin 'openclaw-pair.mjs' 'switchboard\openclaw-device.json' $code -More "$($relay.Id)" | ForEach-Object {
                if ($_ -cmatch '\A[0-9a-f]{64}\z') { $device=$_ } else { $_ }
            }
            if (!$device) { throw 'No login was made' }
            "OpenClaw is paired for this account. Device: $device"
        } finally { $relay.Dispose() }
    }
    else {
        Stop-StandingService
        if ($ServiceAction -eq 'Undo') { Undo-StandingService; 'Undone. The earlier release is back and the account is disabled.' }
        else { 'Everyday answering is off.' }
        # Everything has ended here. A forced end still means an answer may have been under way at the gateway.
        if ($unsure -contains $StandingForced) { "$StandingForced The next start checks it first." }
        $unsure=@($unsure | Where-Object { $_ -cne $StandingForced })
    }
} catch {
    if ($ServiceAction -notin 'Stop','Undo') { throw }
    $state=if (@($unsure | Where-Object { $_ -cne $StandingForced }).Count) { 'NOT CONFIRMED OFF' } else { 'Answering is off, but the rest did not finish' }
    throw "${state}: $($_.Exception.Message) $($unsure -join '; ')"
} finally {
    foreach ($holder in $held) { $holder.Dispose() }
    if ($mine) { $lock.ReleaseMutex() }
    if ($lock) { $lock.Dispose() }
}
if ($unsure.Count) { throw "NOT CONFIRMED OFF: $($unsure -join '; ')" }
