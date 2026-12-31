# Signs the Paperclip server in to the owner's Claude, Antigravity, ChatGPT or Grok plan for the Switchboard line. Run as the owner, in a normal window.
# ChatGPT and Grok work the other way round: the server makes the short code, and the owner enters or checks it on their page.
# It opens the sign-in page in the owner's browser and sends the short code the owner copies there straight to the server.
# The code goes from the clipboard to the server only: it is never shown, saved or logged, and the clipboard is cleared after. Clipboard history can keep it, but it works once.
param([Parameter(Mandatory)][ValidateSet('claude','antigravity','chatgpt','grok')][string]$Agent,
    [string]$Server='paperclip-cloud',
    [Parameter(Mandatory)][ValidatePattern('\A/[A-Za-z0-9._/-]+/cloud-(plans|chatgpt)-install\.sh\z')][string]$Installer,
    [string]$Ssh="$env:SystemRoot\System32\OpenSSH\ssh.exe",
    # Tests only: what stands in for the owner's browser, key press and clipboard.
    [scriptblock]$Open={ param($link) Start-Process $link },
    [scriptblock]$Ask={ param($text) Read-Host $text },
    [scriptblock]$Put={ param($text) Set-Clipboard -Value $text },
    [scriptblock]$Clip={ Get-Clipboard -Raw },
    [scriptblock]$Wipe={ Set-Clipboard -Value ' ' })
$ErrorActionPreference='Stop'
if (($Agent -in 'chatgpt','grok') -ne ($Installer -clike '*/cloud-chatgpt-install.sh')) { throw 'That installer is for another agent' }
$command=if ($Agent -eq 'chatgpt') { 'sign-in' } else { "sign-in $Agent" }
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
$start=[Diagnostics.ProcessStartInfo]::new($Ssh,"-T -o BatchMode=yes $Server `"sudo -n bash $Installer $command`"")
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
        elseif ($Agent -eq 'chatgpt' -and $line -cmatch '\AOpen (https://auth\.openai\.com/codex/device) and enter this code: ([A-Z0-9-]{6,20})\z') {
            $link=$Matches[1]
            $short=$Matches[2]
            Write-Host "The code is: $short" -ForegroundColor Cyan
            try { & $Put $short; Write-Host 'It is copied. Paste it on the page that opens, then press Continue. Never send it to anyone.' }
            catch { Write-Host 'Type it on the page that opens, then press Continue. Never send it to anyone.' }
            Write-Host "If no page opens, open this link: $link"
            & $Open $link
            Write-Host 'Waiting for you to finish on the page. The code lasts 15 minutes.'
        }
        elseif ($Agent -eq 'grok' -and $line -cmatch '\AOpen (https://(?:[a-z0-9-]+\.)*x\.ai/\S+) and check that it shows this code: ([A-Za-z0-9-]{4,20})\z') {
            $link=$Matches[1]
            Write-Host "The page should show this code: $($Matches[2])" -ForegroundColor Cyan
            Write-Host 'If it does, approve. If it differs, close the page and this window. Never send the code to anyone.'
            Write-Host "If no page opens, open this link: $link"
            & $Open $link
            Write-Host 'Waiting for you to finish on the page.'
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
