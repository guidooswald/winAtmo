' Launches winAtmo in dev mode (npm run dev) completely hidden in the background
' without opening a visible terminal/console window.
Option Explicit

Dim fso, shell, repoDir
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

repoDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = repoDir
shell.Run "cmd.exe /c npm run dev", 0, False
