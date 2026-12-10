@echo off
cd /d "%~dp0"
echo Fresh test: 50 checked clips no model has trained on, every model side by side...
"%~dp0env\Scripts\python.exe" scripts\fresh_test.py >> "%~dp0logs\fresh50_log.txt" 2>&1
"%~dp0env\Scripts\python.exe" scripts\evaluate.py --manifest manifests\fresh50.json --tag FRESH50 >> "%~dp0logs\fresh50_log.txt" 2>&1
echo ==== FRESH50 DONE ==== >> "%~dp0logs\fresh50_log.txt"
echo Done - see reports\FRESH50_comparison_report.md
timeout /t 15
