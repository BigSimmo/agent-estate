' Paperclip daily board review & anti-staleness detached launcher (non-elevated, hidden window)
Option Explicit
Dim sh, fso, cmd, code, logDir, outLog, errRunLog, errArchive, stderrText, f, outStream
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
sh.CurrentDirectory = "C:\Users\joshs\.paperclip\bridges"
logDir = "C:\Users\joshs\.paperclip\instances\default\logs"
outLog = logDir & "\board-review.log"
errRunLog = logDir & "\board-review-stderr.log"
errArchive = logDir & "\board-review.err.log"
' 12 Dec 2026: --no-notify; the Paperclip VM sweeper now sends the 08:30 digest and stale alerts (Josh approved, card 00:24 UTC). Board Review still runs silently as backup triage.
cmd = "cmd.exe /d /s /c """"C:\Users\joshs\AppData\Local\Programs\Python\Python312\python.exe"" -B ""C:\Users\joshs\.paperclip\bridges\paperclip-board-review.py"" --notify-cooldown-hours 23.5 --repeat-notify-hours 71.5 --create-or-update-triage-issue --triage-agent hermes-local --auto-cancel-test-canaries --test-canary-expire-hours 24 --stale-active-hours 24 --stale-blocked-hours 48 --no-notify --json < NUL > """ & outLog & """ 2> """ & errRunLog & """"""
code = sh.Run(cmd, 0, True)
On Error Resume Next
stderrText = ""
If fso.FileExists(errRunLog) Then
  If fso.GetFile(errRunLog).Size > 0 Then
    Set f = fso.OpenTextFile(errRunLog, 1, False)
    stderrText = f.ReadAll
    f.Close
  End If
End If
If code <> 0 Or Len(Trim(stderrText)) > 0 Then
  If fso.FileExists(errArchive) Then
    If fso.GetFile(errArchive).Size > 524288 Then
      If fso.FileExists(errArchive & ".1") Then fso.DeleteFile errArchive & ".1", True
      fso.MoveFile errArchive, errArchive & ".1"
    End If
  End If
  Set outStream = fso.OpenTextFile(errArchive, 8, True)
  outStream.WriteLine "=== " & Now & " | exit=" & code & " ==="
  If Len(Trim(stderrText)) > 0 Then outStream.WriteLine stderrText
  outStream.Close
End If
On Error GoTo 0
WScript.Quit code
