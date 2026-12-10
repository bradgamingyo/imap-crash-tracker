@echo off
cd /d "%~dp0"
set TMP=G:\IMAP NeMo\tmp
set TEMP=G:\IMAP NeMo\tmp
"%~dp0env\Scripts\python.exe" "%~dp0scripts\collect.py" >> "%~dp0logs\collect_log.txt" 2>&1
