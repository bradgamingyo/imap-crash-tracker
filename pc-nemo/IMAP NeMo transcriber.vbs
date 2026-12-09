' Starts the IMAP NeMo transcriber hidden (no window). Put in the Startup folder by install.bat.
Set sh = CreateObject("WScript.Shell")
dir = "C:\Users\bucha\Documents\IMAP NeMo\"
sh.CurrentDirectory = dir
sh.Run """G:\IMAP NeMo\venv\Scripts\pythonw.exe"" """ & dir & "asr_agent.py""", 0, False
