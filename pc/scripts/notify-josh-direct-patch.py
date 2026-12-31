"""Make notify-josh.ps1 send every alert itself. Usage: patch_notify.py IN OUT. Works on the live and the saved copy."""
import re, sys
raw = open(sys.argv[1], 'rb').read()
bom = raw.startswith(b'\xef\xbb\xbf')
s = raw.decode('utf-8-sig'); crlf = '\r\n' in s; s = s.replace('\r\n', '\n')
def sub(a, b, count=1):
    global s
    assert s.count(a) == count, (s.count(a), a[:70])
    s = s.replace(a, b)
def cut(start, end, new=''):
    global s
    i = s.index(start); j = s.index(end, i); s = s[:i] + new + s[j:]
cut('# Route: writes severity', '# Calm Mode mutes', '''# Route: writes severity-tagged alert text atomically (.tmp then rename to <stamp>-<SEV>-<hex>.txt) into
# C:\\Users\\joshs\\hermes-cloud-inbox\\alerts\\new\\, then sends it straight to Telegram and files it to failed-local-sent\\.
# The file comes first, so an alert outlives a failed send or a caller that gives up waiting: watchdog.ps1 sends
# anything still in new\\ after 12 minutes. Hermes Cloud is not needed (josh, 31 Dec 2026).
''')
cut('function Test-CloudSnapshotStale(', 'function Get-EstateContextMode(')
sub("""  [string]$CloudSnapshotPath = 'C:\\Users\\joshs\\hermes-cloud-inbox\\status\\cloud-snapshot.json',\n""",
    """  [string]$CloudSnapshotPath,  # no longer used; kept so older callers don't fail\n""")
s = re.sub(r"\n\$cloudStale = \(\$severity[^\n]*\n", "\n", s); assert '$cloudStale =' not in s
sub('direct_bypass = [bool]$cloudStale', 'direct_bypass = $true')
cut('# P0-2: If RED/ESTOP and Cloud', '# One retry after a failed queue write')
sub('({2} chars) for cloud relay" -f', '({2} chars)" -f')
i = s.index("""    if ($Json) {\n      [ordered]@{ ok = $true; dry_run = $false; muted = $false; severity = $severity; direct_bypass = $false; file = "$name.txt" }""")
s = s[:i] + '''    $directSent = $false
    try { $directSent = (Send-TelegramDirectLocal $text) -eq $true } catch { }
    if ($directSent) {
      try {
        $sentDir = Join-Path $alerts 'failed-local-sent'
        New-Item -ItemType Directory -Force $sentDir -ErrorAction Stop | Out-Null
        Move-Item -LiteralPath $final -Destination (Join-Path $sentDir "$name.txt") -Force -ErrorAction Stop
        Log ("direct: sent {0}" -f "$name.txt")
      } catch { Log ("direct: sent {0}, but could not file it ({1})" -f "$name.txt", $_.Exception.GetType().Name) }
    } else { Log ("direct: NOT sent {0}; left in new for the watchdog" -f "$name.txt") }
''' + s[i:].replace('direct_bypass = $false', 'direct_bypass = $directSent', 1)
assert s.rstrip().endswith('exit 1')
s = s.rstrip()[:-len('exit 1')] + '''# The file could not be written (a full disk, say): send it anyway.
$directSent = $false
try { $directSent = (Send-TelegramDirectLocal $text) -eq $true } catch { }
if ($directSent) {
  if ($Json) { [ordered]@{ ok = $true; dry_run = $false; muted = $false; severity = $severity; direct_bypass = $true; file = $null } | ConvertTo-Json -Compress }
  exit 0
}
exit 1
'''
if crlf: s = s.replace('\n', '\r\n')
open(sys.argv[2], 'wb').write((b'\xef\xbb\xbf' if bom else b'') + s.encode())
