@echo off
cd /d "%~dp0"
echo Comparing NeMo with Whisper on today's earlier radio clips...
"G:\IMAP NeMo\venv\Scripts\python.exe" compare.py > compare_log.txt 2>&1
echo Done - see compare.txt
timeout /t 10
