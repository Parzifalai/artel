' Artel: run from source without a console window (rebuilds when code changed, then opens the app)
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.Run "node """ & dir & "\launch.mjs""", 0, False
