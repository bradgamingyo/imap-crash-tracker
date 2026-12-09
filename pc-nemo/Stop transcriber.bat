@echo off
wmic process where "name='pythonw.exe' and commandline like '%%asr_agent.py%%'" call terminate
echo Stopped. It starts again at the next Windows login (or run "IMAP NeMo transcriber.vbs").
pause
