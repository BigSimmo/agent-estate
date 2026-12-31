# Signs the Paperclip server in to the owner's Claude or Antigravity plan for the Switchboard line. Run as the owner, in a normal window.
# It opens the sign-in page in the owner's browser and sends the short code the owner copies there straight to the server.
# The code goes from the clipboard to the server only: it is never shown, saved or logged, and the clipboard is cleared after. Clipboard history can keep it, but it works once.
param([Parameter(Mandatory)][ValidateSet('claude','antigravity')][string]$Agent,
    [string]$Server='paperclip-cloud',
    [Parameter(Mandatory)][ValidatePattern('\A/[A-Za-z0-9._/-]+/cloud-plans-install\.sh\z')][string]$Installer,
    [string]$Ssh="$env:SystemRoot\System32\OpenSSH\ssh.exe",
    # Tests only: what stands in for the owner's browser, key press and clipboard.
    [scriptblock]$Open={ param($link) Start-Process $link },
    [scriptblock]$Ask={ param($text) Read-Host $text },
    [scriptblock]$Clip={ Get-Clipboard -Raw },
    [scriptblock]$Wipe={ Set-Clipboard -Value ' ' })
$ErrorActionPreference='Stop'
$shape=if ($Agent -eq 'claude') { '\A[\w-]{20,500}#[\w-]{20,500}\z' } else { '\A[\x21-\x7e]{10,4000}\z' }
$site=if ($Agent -eq 'claude') { '\Ahttps://claude\.(ai|com)/\S+\z' } else { '\Ahttps://accounts\.google\.com/\S+\z' }

function Send-Code($Process) {
    while ($true) {
        $null=& $Ask 'On the page, sign in, approve, and press Copy next to the code. Then come back here and press Enter'
        $code=try { "$(& $Clip)".Trim() } catch { '' } # Another program can hold the clipboard for a moment.
        if ($code -cmatch $shape -and $code -cnotmatch '\Ahttps?://') { break }
        Write-Host 'The copied text is not the code yet. Press Copy on the page, then try again.' -ForegroundColor Yellow
    }
    $Process.StandardInput.Write("$code`n")
    $Process.StandardInput.Flush()
    try { & $Wipe } catch { Write-Host 'Could not clear the clipboard. Please copy something else afterwards.' -ForegroundColor Yellow }
    Write-Host 'Code sent. Checking...'
}

function Send-Plan($Process) {
    $Process.StandardInput.Write("$("$(& $Ask 'Type the number of your personal plan and press Enter')".Trim())`n")
    $Process.StandardInput.Flush()
}

try { [Console]::InputEncoding=[Text.Encoding]::ASCII } catch { } # A UTF-8 console would put a mark in front of the code.
$start=[Diagnostics.ProcessStartInfo]::new($Ssh,"-T -o BatchMode=yes $Server `"sudo -n bash $Installer sign-in $Agent`"")
$start.UseShellExecute=$false
$start.RedirectStandardInput=$true
$start.RedirectStandardOutput=$true
$process=[Diagnostics.Process]::Start($start)
$done=$false
$choosing=$false
try {
    Write-Host "Starting the $Agent sign-in on the server. The page opens by itself in a few seconds."
    while ($null -ne ($line=$process.StandardOutput.ReadLine())) {
        if ($line -cmatch '\A(?:LINK |Open this link and sign in: )(\S+)\z') {
            $link=$Matches[1]
            if ($link -cnotmatch $site) { throw 'Unexpected sign-in page' }
            Write-Host "If no page opens, open this link: $link"
            & $Open $link
        }
        elseif ($line -ceq 'CODE' -or $line -clike 'Then paste the code*') { Send-Code $process }
        elseif ($line -ceq 'AGAIN' -or $line -clike 'That was not it.*') {
            Write-Host 'That was not accepted.' -ForegroundColor Yellow
            if ($choosing) { Send-Plan $process } else { Send-Code $process }
        }
        elseif ($line -clike 'Type the number of the personal plan*') {
            $choosing=$true
            Send-Plan $process
        }
        elseif ($line -ceq "${Agent}: signed in on this server") { $done=$true }
        elseif ($line -cmatch '\A {2}\d{1,2}\. ') { Write-Host $line }
    }
    $process.WaitForExit()
    if (!$done -or $process.ExitCode -ne 0) { throw 'The sign-in was not finished. Nothing was saved.' }
    Write-Host "Done. $Agent is signed in on the server. You can close this window." -ForegroundColor Green
} finally {
    if (!$process.HasExited) { $process.Kill() }
    $process.Dispose()
}
