@echo off
cd /d "%~dp0"
echo Round 3: training on your checked clips, then comparing every model on the held-out test clips.
echo This can take an hour or more. Leave this window open.
call "%~dp0train.bat" --name round3 --epochs 70 --patience 12
echo Training finished. Running the comparison...
"%~dp0env\Scripts\python.exe" scripts\evaluate.py >> "%~dp0logs\evaluate_log.txt" 2>&1
echo ==== ROUND3 DONE ==== >> "%~dp0logs\evaluate_log.txt"
echo Done - see reports\comparison_report.md
timeout /t 30
