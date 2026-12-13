' Notion -> Paperclip -> Hermes Cloud coding dispatch detached launcher (non-elevated, hidden window)
Option Explicit
' JOSA-501 (13 Dec 2026): dot Task Ledger archived read-only; ledger writes off.
WScript.Quit 0
Dim sh, fso, cmd, code, logDir, outLog, errRunLog, errArchive, stderrText, f, outStream
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
sh.CurrentDirectory = "C:\Users\joshs\.paperclip\bridges"
logDir = "C:\Users\joshs\.paperclip\instances\default\logs"
outLog = logDir & "\notion-dispatch.log"
errRunLog = logDir & "\notion-dispatch-stderr.log"
errArchive = logDir & "\notion-dispatch.err.log"
cmd = "cmd.exe /d /s /c """"C:\Users\joshs\AppData\Local\Programs\Python\Python312\python.exe"" -B ""C:\Users\joshs\.paperclip\bridges\notion-to-hermes-cloud.py"" < NUL > """ & outLog & """ 2> """ & errRunLog & """"""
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
