# Synthetic manifest, ACL and byte checks only. No files are installed or tasks accessed.
. "$PSScriptRoot\switchboard-isolation.ps1"
. "$PSScriptRoot\switchboard-release.ps1"

function Assert-ReleaseTest([bool]$Ok) { if (!$Ok) { throw 'Synthetic release policy check failed' } }
function Assert-ReleaseRefused([scriptblock]$Action) {
    try { $null = & $Action } catch { return }
    throw 'Expected release policy refusal'
}

$task = @('S-1-5-87-1-2-3-4-5','S-1-5-87-2-3-4-5-6','S-1-5-87-3-4-5-6-7')
$desktop = 'S-1-5-21-1-2-3-1001'
$hash = 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD'
$entry = @{Source='C:\Synthetic\fixture';Hash=$hash}
$manifest = @{ 'SwitchboardSession.exe'=$entry; 'SwitchboardSend.exe'=$entry;
    'release1\pc\worker\vendor\light-filter.mjs'=$entry; 'release1\pc\worker\vendor\light-finder.mjs'=$entry; 'release1\pc\worker\vendor\patient-filter.mjs'=$entry; 'release1\pc\worker\vendor\sensitive-patterns.json'=$entry }
foreach ($file in 'agents.mjs','pc-session.mjs','pc-line.mjs','pc-pipe.mjs','host.mjs','openclaw-answer.mjs','hermes-answer.py','hermes-cloud-ssh.mjs','hermes-cloud-answer.py','api-answer.mjs',
    'pc-send.mjs','trial-sender.mjs','trial.mjs') { $manifest["release1\vm\switchboard\$file"]=$entry }
foreach ($file in 'hardstops.mjs','protect-ward-flow.mjs','save-before-delete.mjs') { $manifest["release1\guards\$file"]=$entry }
Assert-ReleaseTest (@(Get-SessionReleasePaths $manifest).Count -eq 21)
$manifest['release1\guards\sender-paths.txt']=$entry
Assert-ReleaseTest (@(Get-SessionReleasePaths $manifest).Count -eq 22)
foreach ($file in 'openclaw-line.mjs','openclaw-pair.mjs','hermes-signin.mjs') { $manifest["release1\vm\switchboard\$file"]=$entry }
Assert-ReleaseTest (@(Get-SessionReleasePaths $manifest).Count -eq 25)
$manifest['release1\guards\..\random.mjs']=$entry
Assert-ReleaseRefused { Get-SessionReleasePaths $manifest }
$manifest.Remove('release1\guards\..\random.mjs')
$manifest.Remove('release1\pc\worker\vendor\sensitive-patterns.json')
Assert-ReleaseRefused { Get-SessionReleasePaths $manifest }
$manifest['release1\pc\worker\vendor\sensitive-patterns.json']=$entry
$manifest.Remove('release1\vm\switchboard\host.mjs')
Assert-ReleaseRefused { Get-SessionReleasePaths $manifest }
$manifest['release1\vm\switchboard\host.mjs']=@{Source='C:\Synthetic\fixture:stream';Hash=$hash}
Assert-ReleaseRefused { Get-SessionReleasePaths $manifest }
$manifest['release1\vm\switchboard\host.mjs']=@{Source='C:\Synthetic\fixture';Hash='invalid'}
Assert-ReleaseRefused { Get-SessionReleasePaths $manifest }

$session = New-SessionReleaseAcl @($task[0],$desktop)
$sender = New-SessionReleaseAcl @($task[1],$task[2])
$package = New-SessionReleaseAcl ($task + $desktop) -Directory
Assert-ReleaseTest (Test-SessionReleaseAcl $session (New-SessionReleaseAcl @($desktop,$task[0])))
Assert-ReleaseTest (!(Test-SessionReleaseAcl $session $sender))
$r = @($package.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
Assert-ReleaseTest ($r.Count -eq 6 -and $package.AreAccessRulesProtected)
foreach ($id in ($task + $desktop)) {
    $ace = @($r | Where-Object { $_.IdentityReference.Value -eq $id })
    Assert-ReleaseTest ($ace.Count -eq 1 -and !$ace[0].IsInherited -and
        $ace[0].FileSystemRights -eq ([Security.AccessControl.FileSystemRights]::ReadAndExecute -bor
            [Security.AccessControl.FileSystemRights]::Synchronize))
}
$task10 = @(foreach ($i in 1..10) { "S-1-5-87-1-2-3-4-$i" })
$package10 = New-SessionReleaseAcl ($task10 + $desktop) -Directory
Assert-ReleaseTest (@($package10.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])).Count -eq 13)
Assert-ReleaseTest (Test-SessionReleaseHash ([Text.Encoding]::ASCII.GetBytes('abc')) $hash)
Assert-ReleaseTest (!(Test-SessionReleaseHash ([Text.Encoding]::ASCII.GetBytes('abd')) $hash))
'PASS synthetic Switchboard release manifest, ACL and byte pins'
