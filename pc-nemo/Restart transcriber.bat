@echo off
cd /d "%~dp0"
echo Restarting the IMAP NeMo transcriber (IMAP-trained model)...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='pythonw.exe'\" | ? { $_.CommandLine -like '*asr_agent.py*' } | % { Stop-Process -Id $_.ProcessId -Force }"
wscript "%~dp0IMAP NeMo transcriber.vbs"
echo Started. It runs hidden; agent_log.txt shows each clip.
timeout /t 8
