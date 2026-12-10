@echo off
rem Builds the dataset from CHECKED transcripts and fine-tunes the model. Re-run to resume after an interruption.
cd /d "%~dp0"
set LOG=%~dp0logs\train_log.txt
echo ==== TRAIN %date% %time% ==== >> "%LOG%"
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='pythonw.exe'\" | ? { $_.CommandLine -like '*asr_agent.py*' } | % { Stop-Process -Id $_.ProcessId -Force }" >> "%LOG%" 2>&1
"%~dp0env\Scripts\python.exe" scripts\make_dataset.py >> "%LOG%" 2>&1
"%~dp0env\Scripts\python.exe" scripts\train.py %* >> "%LOG%" 2>&1
echo ==== TRAIN DONE %date% %time% ==== >> "%LOG%"
