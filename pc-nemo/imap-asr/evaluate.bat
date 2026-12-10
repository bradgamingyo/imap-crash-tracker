@echo off
cd /d "%~dp0"
"%~dp0env\Scripts\python.exe" scripts\evaluate.py %* >> "%~dp0logs\evaluate_log.txt" 2>&1
echo See reports\comparison_report.md
timeout /t 10
