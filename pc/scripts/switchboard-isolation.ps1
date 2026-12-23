# Trial PC only. This first gate does not use 1Password or start any agent.
[CmdletBinding()]
param(
    [ValidateSet('Preview','Apply','Verify','Resume','Probe','Undo')][string]$Mode = 'Preview',
    [ValidateRange(0,9)][int]$Index = 0,
    [string]$Sids,
    [string]$ProbeSource
)
$ErrorActionPreference = 'Stop'
$TrialRoot = 'C:\Program Files\SwitchboardTrial'
$TrialScript = "$TrialRoot\switchboard-isolation.ps1"
$TrialShell = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$ProbeNode = 'C:\Program Files\nodejs\node.exe'
$ProbePath = "$TrialRoot\switchboard-probe-v4.exe"
# Note (CS-5): $ProbeDigest intentionally remains pinned to the reviewed 3-role probe binary
# until a 10-role provisioning cutover rebuilds and re-pins the helper executables.
$ProbeDigest = '6B56E47F762E658E744DB1585C3685086B094DFB1B4D5555C431DE1FBC8D74DE'
# Canonical 9-agent IDs (alphabetical, matching trust.mjs and edge-platform src/switchboardStops.ts).
$AllAgentIds = @('antigravity','claude-cli','codex','dot','grok-bot','hermes-cloud','hermes-local','openclaw-cloud','openclaw-local')
# Role indices 0..9 preserve existing 0=pc, 1=hermes-local, 2=openclaw-cloud.
$AllTrialRoles = @('pc','hermes-local','openclaw-cloud','antigravity','claude-cli','codex','dot','grok-bot','hermes-cloud','openclaw-local')
$AllTrialDisplayNames = @('PC Host','Hermes Local','OpenClaw Cloud','Antigravity','Claude CLI','Codex','Dot','Grok Bot','Hermes Cloud','OpenClaw Local')
$AllTrialNames = @(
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
# Default legacy 3-task scope stays intact for already-provisioned installations.
$TrialNames = @($AllTrialNames[0..2])
$TrialTag = 'Switchboard restricted reader v1, synthetic isolation only'

function Get-TrialNames([int]$Count = 3) {
    if ($Count -notin 3, 10) { throw 'Expected 3 or 10 trial roles' }
    return @($AllTrialNames[0..($Count - 1)])
}

function Get-TrialSids([switch]$All) {
    $names = if ($All) { $AllTrialNames } else { $TrialNames }
    foreach ($name in $names) {
        $s = & 'C:\Windows\System32\schtasks.exe' /showsid /tn $name | Out-String
        if ($LASTEXITCODE -or $s -notmatch 'S-1-5-87(?:-\d+){5}\b') { throw 'Cannot determine task SID' }
        $Matches[0]
    }
}

function Test-TrialIdentity([string]$Expected,[string[]]$Groups) {
    $tasks = @($Groups | Where-Object { $_ -like 'S-1-5-87-*' })
    return ($tasks.Count -eq 1 -and $tasks[0] -ceq $Expected)
}

function New-TrialAcl([string]$Reader, [switch]$Directory) {
    $acl = if ($Directory) { [Security.AccessControl.DirectorySecurity]::new() }
           else { [Security.AccessControl.FileSecurity]::new() }
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
    foreach ($sid in 'S-1-5-18','S-1-5-32-544',$Reader) {
        $rights = if ($sid -eq $Reader) { 'ReadAndExecute' } else { 'FullControl' }
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($sid),$rights,'Allow'))
    }
    return $acl
}

function Get-OldTrialAction([int]$Number,[string[]]$Ids) {
    '"{0}" -NoLogo -NoProfile -NonInteractive -File "{1}" -Mode Probe -Index {2} -Sids {3}' -f $TrialShell,$TrialScript,$Number,($Ids -join ',')
}

function New-TrialAction([int]$Number,[string[]]$Ids) {
    '"{0}" {1} {2}' -f $ProbePath,$Number,($Ids -join ',')
}

function Get-LegacyActions([int]$Number,[string[]]$Ids) {
    Get-OldTrialAction $Number $Ids
    foreach ($suffix in '','-v2','-v3') {
        '"{0}" --no-addons "{1}\switchboard-probe{2}.mjs" {3} {4}' -f $ProbeNode,$TrialRoot,$suffix,$Number,($Ids -join ',')
    }
}

function Get-TrialExec([int]$Number,[string[]]$Ids) {
    $cmd = New-TrialAction $Number $Ids
    New-ScheduledTaskAction -Execute $ProbePath -Argument $cmd.Substring($ProbePath.Length + 3) -WorkingDirectory $TrialRoot
}

function Set-ProbePriority($Settings) {
    # Diagnostic only. Normal Windows priority avoids starving the one-minute proof.
    if ($Settings.Priority -notin 6,7) { throw 'Unexpected probe priority' }
    $Settings.Priority = 6
}

function Install-TrialProbe {
    if ((Get-FileHash -LiteralPath $ProbeNode).Hash -ne '3602F2BB1A10F2CBAB4C36886218A33C1AB3DB87290E73B033C46C77147D0237') { throw 'Unexpected Node runtime' }
    if (!(Test-Path -LiteralPath $ProbePath)) {
        if (!$ProbeSource) { throw 'Provide the independently verified probe binary' }
        Assert-TrialPath $ProbeSource
        $handle = [IO.File]::Open($ProbeSource,'Open','Read','Read')
        try {
            if ((Get-FileHash -LiteralPath $ProbeSource).Hash -ne $ProbeDigest) { throw 'Unexpected probe source' }
            [IO.File]::Copy($ProbeSource,$ProbePath,$false)
        } finally { $handle.Dispose() }
        Set-Acl -LiteralPath $ProbePath -AclObject (New-TrialAcl -Reader 'S-1-5-19')
    }
    Assert-TrialPath $ProbePath
    if ((Get-FileHash -LiteralPath $ProbePath).Hash -ne $ProbeDigest -or
        !(Test-TrialAcl (Get-Acl -LiteralPath $ProbePath) 'S-1-5-19')) { throw 'Untrusted diagnostic' }
}

function Test-TrialProbe {
    $ids = @($Sids.Split(','))
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($ids.Count -notin 3, 10 -or $Index -ge $ids.Count -or $me.User.Value -ne 'S-1-5-19' -or
        !(Test-TrialIdentity $ids[$Index] @($me.Groups | ForEach-Object { $_.Value }))) { exit 41 }
    # Open only. No write, deletion or permission change is performed, even on a bad ACL.
    foreach ($j in 0..($ids.Count - 1)) {
        $file = "$TrialRoot\reader-$j.marker"
        foreach ($access in 'Read','Write') {
            $allowed = $false
            try {
                $handle = [IO.File]::Open($file,'Open',$access,'ReadWrite')
                try { $allowed = $true } finally { $handle.Dispose() }
            } catch [UnauthorizedAccessException] {}
            if ($allowed -ne ($Index -eq $j -and $access -eq 'Read')) { exit 42 }
        }
    }
    exit 0
}

function Test-CurrentAction($Task,[int]$Number,[string[]]$Ids) {
    $cmd = '"{0}" {1}' -f $Task.Actions[0].Execute,$Task.Actions[0].Arguments
    return ($cmd -ceq (New-TrialAction $Number $Ids))
}

function Get-TrialTask([int]$Number, [string[]]$Ids) {
    $expectedName = if ($Number -lt $TrialNames.Count) { $TrialNames[$Number] } else { $AllTrialNames[$Number] }
    $t = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object TaskName -CEQ $expectedName
    if (!$t) { return }
    $cmd = '"{0}" {1}' -f $t.Actions[0].Execute,$t.Actions[0].Arguments
    if ($t.Description -cne $TrialTag -or $t.Actions.Count -ne 1 -or $t.Triggers -or
        ($cmd -cne (New-TrialAction $Number $Ids) -and $cmd -cnotin @(Get-LegacyActions $Number $Ids)) -or
        $t.Actions[0].WorkingDirectory -ine $TrialRoot -or
        $t.Principal.UserId -notin @('S-1-5-19','LOCAL SERVICE','NT AUTHORITY\LOCAL SERVICE') -or
        $t.Principal.ProcessTokenSidType -ne 'Unrestricted') { throw 'Existing task does not match the approved action' }
    $t
}

function Assert-TrialPath([string]$Path) {
    $item = Get-Item -Force -LiteralPath $Path
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing redirected path' }
}

function Test-TrialAcl($Actual,[string]$Reader,[switch]$Directory) {
    # Windows can record the auto-inherited control bit even for a protected DACL.
    # Require the same owner, protection and complete set of explicit ACEs.
    $sid = [Security.Principal.SecurityIdentifier]
    if (!$Actual.AreAccessRulesProtected -or $Actual.GetOwner($sid).Value -ne 'S-1-5-32-544') { return $false }
    $expected = New-TrialAcl -Reader $Reader -Directory:$Directory
    $a = [Security.AccessControl.RawSecurityDescriptor]::new($Actual.GetSecurityDescriptorBinaryForm(),0)
    $b = [Security.AccessControl.RawSecurityDescriptor]::new($expected.GetSecurityDescriptorBinaryForm(),0)
    if ($null -eq $a.DiscretionaryAcl -or $a.DiscretionaryAcl.Count -ne $b.DiscretionaryAcl.Count) { return $false }
    foreach ($rule in $b.DiscretionaryAcl) {
        $matchesFound = @($a.DiscretionaryAcl | Where-Object { $_.Equals($rule) })
        if ($matchesFound.Count -ne 1) { return $false }
    }
    return $true
}

function Assert-TrialFiles([string[]]$Ids) {
    Assert-TrialPath $TrialRoot
    Assert-TrialPath $TrialScript
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $TrialRoot) 'S-1-5-19' -Directory)) { throw 'Unexpected root ACL' }
    if (!(Test-TrialAcl (Get-Acl -LiteralPath $TrialScript) 'S-1-5-19')) { throw 'Unexpected probe ACL' }
    $known = @((Get-FileHash -LiteralPath $PSCommandPath).Hash,'C78CABA95B9DCB8D142A975C2A1DFEA0FE6AE62C32EECF2DE9C6D746512B6DCE')
    if ((Get-FileHash -LiteralPath $TrialScript).Hash -notin $known) { throw 'Installed code differs' }
    foreach ($i in 0..($Ids.Count - 1)) {
        $file = "$TrialRoot\reader-$i.marker"
        Assert-TrialPath $file
        $acl = Get-Acl -LiteralPath $file
        if (!(Test-TrialAcl $acl $Ids[$i])) { throw 'Unexpected marker ACL' }
    }
}

function Confirm-TrialProof([string[]]$Ids) {
    Assert-TrialFiles $Ids
    Install-TrialProbe
    foreach ($i in 0..($Ids.Count - 1)) {
        $taskName = if ($i -lt $TrialNames.Count) { $TrialNames[$i] } else { $AllTrialNames[$i] }
        $t = Get-TrialTask $i $Ids
        if (!$t -or $t.State -ne 'Ready' -or !(Test-CurrentAction $t $i $Ids)) { throw 'Expected an idle verified reader' }
        $before = ($t | Get-ScheduledTaskInfo).LastRunTime
        Start-ScheduledTask -InputObject $t
        $until = [DateTime]::UtcNow.AddSeconds(60)
        do {
            Start-Sleep -Milliseconds 400
            $current = Get-ScheduledTask -TaskPath '\' -TaskName $taskName
            $info = Get-ScheduledTaskInfo -InputObject $current
            if ([DateTime]::UtcNow -gt $until) { throw 'Reader test timed out' }
        } until ($info.LastRunTime -gt $before -and $current.State -eq 'Ready' -and $info.LastTaskResult -ne 267009)
        if ($info.LastTaskResult -ne 0) { throw "Reader $i failed with status $($info.LastTaskResult)" }
        "Reader $i PASS: assigned SID present, own read, peer read denials and write denials"
    }
}

if ($MyInvocation.InvocationName -eq '.') { return }
if ($Mode -eq 'Probe') { Test-TrialProbe }
$ids = @(Get-TrialSids)
if (@($ids | Sort-Object -Unique).Count -ne 3) { throw 'SID collision' }
if ($Mode -eq 'Preview') {
    'Preview only. Three on-demand Local Service tasks, synthetic markers only. No network or keys.'
    $TrialNames
    return
}
if (![Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'One-time administrator elevation required' }
if ($Mode -eq 'Undo') {
    foreach ($i in 0..2) {
        $owned = Get-TrialTask $i $ids
        if ($owned) {
            if ($owned.State -eq 'Running') { Stop-ScheduledTask -InputObject $owned }
            Unregister-ScheduledTask -InputObject $owned -Confirm:$false
        }
    }
    'Removed owned probe tasks. Protected files retained.'
    return
}
if ($Mode -eq 'Verify') { Confirm-TrialProof $ids; return }
if ($Mode -eq 'Resume') {
    Assert-TrialFiles $ids
    $tasks = foreach ($i in 0..2) {
        $t = Get-TrialTask $i $ids
        if (!$t -or $t.State -ne 'Disabled') { throw 'Expected the three disabled diagnostic tasks' }
        $t
    }
    Install-TrialProbe
    try {
        foreach ($i in 0..2) {
            $settings = $tasks[$i].Settings
            if (!(Test-CurrentAction $tasks[$i] $i $ids) -or $settings.Priority -ne 6) {
                Set-ProbePriority $settings
                Set-ScheduledTask -TaskPath '\' -TaskName $TrialNames[$i] -Action (Get-TrialExec $i $ids) -Settings $settings | Out-Null
            }
            $owned = Get-TrialTask $i $ids
            if (!$owned -or $owned.Settings.Priority -ne 6 -or !(Test-CurrentAction $owned $i $ids)) { throw 'Incorrect probe' }
            Enable-ScheduledTask -InputObject $owned | Out-Null
        }
        Confirm-TrialProof $ids
    } finally {
        $failures = 0
        foreach ($i in 0..2) {
            try { Disable-ScheduledTask -InputObject (Get-TrialTask $i $ids) | Out-Null }
            catch { $failures++ }
        }
        if ($failures) { throw 'Could not disable every owned task' }
    }
    return
}
Assert-TrialPath 'C:\Program Files'
if (Test-Path -LiteralPath $TrialRoot) { throw 'Directory exists. Verify separately, never overwrite.' }
foreach ($i in 0..2) { if (Get-TrialTask $i $ids) { throw 'Task exists. No changes.' } }
# Windows PowerShell 5.1 can set the security descriptor atomically at directory creation.
$null = [IO.Directory]::CreateDirectory($TrialRoot,(New-TrialAcl -Directory -Reader 'S-1-5-19'))
Assert-TrialPath $TrialRoot
[IO.File]::Copy($PSCommandPath,$TrialScript,$false)
Set-Acl -LiteralPath $TrialScript -AclObject (New-TrialAcl -Reader 'S-1-5-19')
Install-TrialProbe
$created = @()
try {
    foreach ($i in 0..2) {
        $file = "$TrialRoot\reader-$i.marker"
        [IO.File]::WriteAllText($file,"synthetic-$i")
        Set-Acl -LiteralPath $file -AclObject (New-TrialAcl -Reader $ids[$i])
        $act = Get-TrialExec $i $ids
        $who = New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount -RunLevel Limited -ProcessTokenSidType Unrestricted
        $opt = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Set-ProbePriority $opt
        $task = New-ScheduledTask -Description $TrialTag -Action $act -Principal $who -Settings $opt
        $null = Register-ScheduledTask -TaskPath '\' -TaskName $TrialNames[$i] -InputObject $task
        $created += $i
    }
    Confirm-TrialProof $ids
} catch {
    foreach ($i in $created) {
        $job = Get-TrialTask $i $ids
        if ($job) { Disable-ScheduledTask -InputObject $job | Out-Null }
    }
    throw
}
