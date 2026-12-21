# Trial PC only. This first gate does not use 1Password or start any agent.
[CmdletBinding()]
param(
    [ValidateSet('Preview','Apply','Verify','Probe','Undo')][string]$Mode = 'Preview',
    [ValidateRange(0,2)][int]$Index = 0,
    [string]$Sids
)
$ErrorActionPreference = 'Stop'
$TrialRoot = 'C:\Program Files\SwitchboardTrial'
$TrialScript = "$TrialRoot\switchboard-isolation.ps1"
$TrialShell = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$TrialNames = @('Estate_Switchboard_Reader_Host','Estate_Switchboard_Reader_Hermes','Estate_Switchboard_Reader_OpenClaw')
$TrialTag = 'Switchboard restricted reader v1, synthetic isolation only'

function Get-TrialSids {
    foreach ($name in $TrialNames) {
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

function New-TrialAction([int]$Number,[string[]]$Ids) {
    '"{0}" -NoLogo -NoProfile -NonInteractive -File "{1}" -Mode Probe -Index {2} -Sids {3}' -f $TrialShell,$TrialScript,$Number,($Ids -join ',')
}

function Test-TrialProbe {
    $ids = @($Sids.Split(','))
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($ids.Count -ne 3 -or $me.User.Value -ne 'S-1-5-19' -or
        !(Test-TrialIdentity $ids[$Index] @($me.Groups | ForEach-Object { $_.Value }))) { exit 41 }
    # Open only. No write, deletion or permission change is performed, even on a bad ACL.
    foreach ($j in 0..2) {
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

function Get-TrialTask([int]$Number, [string[]]$Ids) {
    $t = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object TaskName -CEQ $TrialNames[$Number]
    if (!$t) { return }
    $cmd = '"{0}" {1}' -f $t.Actions[0].Execute,$t.Actions[0].Arguments
    if ($t.Description -cne $TrialTag -or $t.Actions.Count -ne 1 -or $t.Triggers -or
        $cmd -cne (New-TrialAction $Number $Ids) -or $t.Actions[0].WorkingDirectory -ine $TrialRoot -or
        $t.Principal.UserId -notin @('S-1-5-19','LOCAL SERVICE','NT AUTHORITY\LOCAL SERVICE') -or
        $t.Principal.ProcessTokenSidType -ne 'Unrestricted') { throw 'Existing task does not match the approved action' }
    $t
}

function Assert-TrialPath([string]$Path) {
    $item = Get-Item -Force -LiteralPath $Path
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing redirected path' }
}

function Confirm-TrialProof([string[]]$Ids) {
    Assert-TrialPath $TrialRoot
    Assert-TrialPath $TrialScript
    if ((Get-FileHash -LiteralPath $TrialScript).Hash -ne (Get-FileHash -LiteralPath $PSCommandPath).Hash) { throw 'Installed code differs' }
    foreach ($i in 0..2) {
        $file = "$TrialRoot\reader-$i.marker"
        Assert-TrialPath $file
        $acl = Get-Acl -LiteralPath $file
        $expected = New-TrialAcl -Reader $Ids[$i]
        if ($acl.GetSecurityDescriptorSddlForm('Owner,Access') -cne $expected.GetSecurityDescriptorSddlForm('Owner,Access')) { throw 'Unexpected marker ACL' }
        $t = Get-TrialTask $i $Ids
        if (!$t -or $t.State -ne 'Ready') { throw 'Expected an idle reader' }
        $before = ($t | Get-ScheduledTaskInfo).LastRunTime
        Start-ScheduledTask -InputObject $t
        $until = [DateTime]::UtcNow.AddSeconds(60)
        do {
            Start-Sleep -Milliseconds 400
            $current = Get-ScheduledTask -TaskPath '\' -TaskName $TrialNames[$i]
            $info = Get-ScheduledTaskInfo -InputObject $current
            if ([DateTime]::UtcNow -gt $until) { throw 'Reader test timed out' }
        } until ($info.LastRunTime -gt $before -and $current.State -eq 'Ready' -and $info.LastTaskResult -ne 267009)
        if ($info.LastTaskResult -ne 0) { throw "Reader $i failed with status $($info.LastTaskResult)" }
        "Reader $i PASS: assigned SID present, own read, two peer read denials and three write denials"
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
Assert-TrialPath 'C:\Program Files'
if (Test-Path -LiteralPath $TrialRoot) { throw 'Directory exists. Verify separately, never overwrite.' }
foreach ($i in 0..2) { if (Get-TrialTask $i $ids) { throw 'Task exists. No changes.' } }
# Windows PowerShell 5.1 can set the security descriptor atomically at directory creation.
$null = [IO.Directory]::CreateDirectory($TrialRoot,(New-TrialAcl -Directory -Reader 'S-1-5-19'))
Assert-TrialPath $TrialRoot
[IO.File]::Copy($PSCommandPath,$TrialScript,$false)
Set-Acl -LiteralPath $TrialScript -AclObject (New-TrialAcl -Reader 'S-1-5-19')
$created = @()
try {
    foreach ($i in 0..2) {
        $file = "$TrialRoot\reader-$i.marker"
        [IO.File]::WriteAllText($file,"synthetic-$i")
        Set-Acl -LiteralPath $file -AclObject (New-TrialAcl -Reader $ids[$i])
        $cmd = New-TrialAction $i $ids
        $act = New-ScheduledTaskAction -Execute $TrialShell -Argument $cmd.Substring($TrialShell.Length + 3) -WorkingDirectory $TrialRoot
        $who = New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount -RunLevel Limited -ProcessTokenSidType Unrestricted
        $opt = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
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
