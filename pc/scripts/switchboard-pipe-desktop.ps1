# Normal (NOT administrator) half of: switchboard-reader-proof.ps1 -Operation Pipe
# Start this FIRST. It waits up to 10 minutes for the administrator half to install the program.
$ErrorActionPreference='Stop'
$me=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if ($me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Use a normal window, not an administrator one' }
$exe='C:\Program Files\SwitchboardTrial\SwitchboardDesktop.exe'
$hash='8776BAF94B8870112394CABE4BB8A781C772647E22BFD29D993AAB32A4F15AFA'
$until=[DateTimeOffset]::UtcNow.AddMinutes(10)
'Waiting. Now run the administrator half.'
while ($true) {
    if ([DateTimeOffset]::UtcNow -ge $until) { throw 'The program never appeared. Nothing was run.' }
    # The file can exist for a moment before it is complete or readable.
    try { if ((Get-FileHash -LiteralPath $exe -ErrorAction Stop).Hash -ceq $hash) { break } } catch {}
    Start-Sleep -Milliseconds 100
}
$held=[IO.File]::Open($exe,'Open','Read','Read')
try {
    if ((Get-FileHash -LiteralPath $exe).Hash -cne $hash) { throw 'Unexpected program' }
    $p=Start-Process -FilePath $exe -ArgumentList 'desktop' -WindowStyle Hidden -PassThru
    $null=$p.Handle
} finally { $held.Dispose() }
if (!$p.WaitForExit(120000)) { $p.Kill(); throw 'Timed out. Stopped the program this window started.' }
"Desktop exit code: $($p.ExitCode)"
exit $p.ExitCode
