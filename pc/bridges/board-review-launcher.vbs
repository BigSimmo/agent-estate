' Paperclip daily board review & anti-staleness detached launcher (non-elevated, hidden window)
Option Explicit
Dim sh, fso, cmd, code, logDir, outLog, errRunLog, errArchive
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
sh.CurrentDirectory = "C:\Users\joshs\.paperclip\bridges"
logDir = "C:\Users\joshs\.paperclip\instances\default\logs"
If Not fso.FolderExists("C:\Users\joshs\.paperclip\instances") Then fso.CreateFolder "C:\Users\joshs\.paperclip\instances"
If Not fso.FolderExists("C:\Users\joshs\.paperclip\instances\default") Then fso.CreateFolder "C:\Users\joshs\.paperclip\instances\default"
If Not fso.FolderExists(logDir) Then fso.CreateFolder logDir
outLog = logDir & "\board-review.log"
errRunLog = logDir & "\board-review-stderr.log"
errArchive = logDir & "\board-review.err.log"
' 12 Dec 2026: --no-notify; the Paperclip VM sweeper now sends the 08:30 digest and stale alerts (Josh approved, card 00:24 UTC).
' 27 Dec 2026: omit --create-or-update-triage-issue on detached scheduled runs because Paperclip cross-issue writes require a Heartbeat run context (VM sweeper owns daily triage).
cmd = "cmd.exe /d /s /c """"C:\Users\joshs\AppData\Local\Programs\Python\Python312\python.exe"" -B ""C:\Users\joshs\.paperclip\bridges\paperclip-board-review.py"" --notify-cooldown-hours 23.5 --repeat-notify-hours 71.5 --auto-cancel-test-canaries --test-canary-expire-hours 24 --stale-active-hours 24 --stale-blocked-hours 48 --no-notify --json < NUL > """ & outLog & """ 2> """ & errRunLog & """"""
code = sh.Run(cmd, 0, True)
KeepErrors "board review", code, errRunLog
' 13 Dec 2026: close Josh's routine in_review tasks for him (proof + nothing vital); vital ones get [needs-josh]. Josh: "Everything in paperclip should be handled by bots/agents".
Dim acCmd, acCode
acCmd = "cmd.exe /d /s /c """"C:\Users\joshs\AppData\Local\Programs\Python\Python312\python.exe"" -B ""C:\Users\joshs\.paperclip\bridges\paperclip-review-autoclose.py"" --apply < NUL > """ & logDir & "\review-autoclose.log"" 2> """ & logDir & "\review-autoclose.err.log"""""
acCode = sh.Run(acCmd, 0, True)
KeepErrors "review autoclose", acCode, logDir & "\review-autoclose.err.log"
' 23 Dec 2026: report the first non-zero result (board review, then autoclose), so a failed step does not look like success.
If code = 0 Then code = acCode
WScript.Quit code

' Each run overwrites its own error file, so copy anything worth reading to the kept one.
Sub KeepErrors(stepName, stepCode, errFile)
  Dim stderrText, f, outStream
  On Error Resume Next
  stderrText = ""
  If fso.FileExists(errFile) Then
    If fso.GetFile(errFile).Size > 0 Then
      Set f = fso.OpenTextFile(errFile, 1, False)
      stderrText = f.ReadAll
      f.Close
    End If
  End If
  If stepCode <> 0 Or Len(Trim(stderrText)) > 0 Then
    If fso.FileExists(errArchive) Then
      If fso.GetFile(errArchive).Size > 524288 Then
        If fso.FileExists(errArchive & ".1") Then fso.DeleteFile errArchive & ".1", True
        fso.MoveFile errArchive, errArchive & ".1"
      End If
    End If
    Set outStream = fso.OpenTextFile(errArchive, 8, True)
    outStream.WriteLine "=== " & Now & " | " & stepName & " | exit=" & stepCode & " ==="
    If Len(Trim(stderrText)) > 0 Then outStream.WriteLine stderrText
    outStream.Close
  End If
End Sub
