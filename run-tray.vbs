' Starts the account switcher tray app without a console window.
' Runs powershell.exe with -WindowStyle Hidden, and
' the 0, False combination means this vbs leaves no window either.
Option Explicit

Dim shell, fso, here, script, psArgs

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

here = fso.GetParentFolderName(WScript.ScriptFullName)
script = fso.BuildPath(here, "tray.ps1")

psArgs = "-NoProfile -WindowStyle Hidden -STA -ExecutionPolicy Bypass -File """ & script & """"
' Start via WMI Win32_Process.Create so the tray never lives inside the Claude app's Windows job
' (e.g. when this vbs is run from a Claude Code terminal). Inside that job the tray would be
' killed together with the app when it closes Claude for a switch. Falls back to shell.Run.
Dim wmi, startup, rc, newPid
rc = -1
On Error Resume Next
Set wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2")
If Err.Number = 0 Then
    Set startup = wmi.Get("Win32_ProcessStartup").SpawnInstance_
    startup.ShowWindow = 0
    rc = wmi.Get("Win32_Process").Create("powershell.exe " & psArgs, here, startup, newPid)
End If
On Error GoTo 0
If rc <> 0 Then shell.Run "powershell.exe " & psArgs, 0, False
