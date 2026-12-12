' Paperclip health watchdog hidden launcher (non-elevated, hidden window)
Option Explicit
Dim sh, cmd, code
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\Users\joshs\.paperclip\scripts"
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""C:\Users\joshs\.paperclip\scripts\paperclip-watchdog.ps1"""
code = sh.Run(cmd, 0, True)
WScript.Quit code
