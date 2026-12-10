@echo off
cd /d "%~dp0"
echo Restarting the transcript check page with today's new transmissions...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='python.exe'\" | ? { $_.CommandLine -like '*review_app.py*' } | % { Stop-Process -Id $_.ProcessId -Force }"
call "%~dp0collect.bat"
type "%~dp0reports\collect_report.txt"
start "" http://127.0.0.1:5077
"%~dp0env\Scripts\python.exe" "%~dp0scripts\review_app.py"
