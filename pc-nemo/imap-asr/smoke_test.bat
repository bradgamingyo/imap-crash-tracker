@echo off
cd /d "%~dp0"
set LOG=%~dp0logs\smoke_log.txt
echo ==== PIPELINE SMOKE TEST %date% %time% (unverified drafts, results are NOT real) ==== > "%LOG%"
echo Stopping the idle NeMo transcriber from earlier so the graphics card is free...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='pythonw.exe'\" | ? { $_.CommandLine -like '*asr_agent.py*' } | % { Stop-Process -Id $_.ProcessId -Force }" >> "%LOG%" 2>&1
set VP=%~dp0env\Scripts\python.exe
echo Building a test dataset from drafts...
"%VP%" scripts\make_dataset.py --smoke >> "%LOG%" 2>&1
echo Short training run (2 epochs)...
"%VP%" scripts\train.py --smoke --epochs 2 --batch 16 --name SMOKE_pipeline >> "%LOG%" 2>&1
echo Comparison run (downloads Whisper large-v3 and turbo the first time)...
"%VP%" scripts\evaluate.py --smoke >> "%LOG%" 2>&1
echo ==== DONE ==== >> "%LOG%"
echo Done.
timeout /t 10
