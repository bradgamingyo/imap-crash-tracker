@echo off
cd /d "%~dp0"
echo Getting the newest IMAP clips first...
call "%~dp0collect.bat"
echo Opening the transcript check page. Keep this window open while you work; close it when done.
start "" http://127.0.0.1:5077
"%~dp0env\Scripts\python.exe" "%~dp0scripts\review_app.py"
