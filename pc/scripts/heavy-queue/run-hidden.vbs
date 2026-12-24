' Starts heavy-queue.mjs with no window, waits, and passes its exit code back to Task Scheduler.
' Usage: wscript.exe //B //Nologo run-hidden.vbs "<node.exe>" "<job id>"
Option Explicit
Dim shell, here, q, code
If WScript.Arguments.Count <> 2 Then WScript.Quit 2
q = Chr(34)
Set shell = CreateObject("WScript.Shell")
here = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
On Error Resume Next ' a launch that fails must not look like success
code = shell.Run(q & WScript.Arguments(0) & q & " " & q & here & "heavy-queue.mjs" & q & " run --job " & q & WScript.Arguments(1) & q, 0, True)
If Err.Number <> 0 Then WScript.Quit 3
WScript.Quit code
