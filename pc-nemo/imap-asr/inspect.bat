@echo off
cd /d "%~dp0"
set O=%~dp0inspect_report.txt
echo ==== PC inspection %date% %time% ==== > "%O%"
echo --- OS --- >> "%O%"
ver >> "%O%"
powershell -NoProfile -Command "Get-CimInstance Win32_OperatingSystem | Select Caption,Version,OSArchitecture,@{n='RAM_GB';e={[math]::Round($_.TotalVisibleMemorySize/1MB,1)}},@{n='FreeRAM_GB';e={[math]::Round($_.FreePhysicalMemory/1MB,1)}} | Format-List" >> "%O%" 2>&1
echo --- CPU --- >> "%O%"
powershell -NoProfile -Command "Get-CimInstance Win32_Processor | Select Name,NumberOfCores,NumberOfLogicalProcessors,MaxClockSpeed | Format-List" >> "%O%" 2>&1
echo --- Disks --- >> "%O%"
powershell -NoProfile -Command "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select DeviceID,VolumeName,@{n='Size_GB';e={[math]::Round($_.Size/1GB,1)}},@{n='Free_GB';e={[math]::Round($_.FreeSpace/1GB,1)}} | Format-Table -AutoSize" >> "%O%" 2>&1
echo --- GPU --- >> "%O%"
nvidia-smi >> "%O%" 2>&1
nvidia-smi --query-gpu=name,memory.total,memory.used,driver_version,compute_cap --format=csv >> "%O%" 2>&1
echo --- CUDA toolkit --- >> "%O%"
where nvcc >> "%O%" 2>&1
echo CUDA_PATH=%CUDA_PATH% >> "%O%"
echo --- Python installs --- >> "%O%"
py -0p >> "%O%" 2>&1
where python >> "%O%" 2>&1
where ffmpeg >> "%O%" 2>&1
echo --- Existing NeMo env (G:) --- >> "%O%"
"G:\IMAP NeMo\venv\Scripts\python.exe" -c "import nemo,torch;print('nemo',nemo.__version__,'torch',torch.__version__,'cuda',torch.version.cuda,torch.cuda.is_available())" >> "%O%" 2>&1
"G:\IMAP NeMo\venv\Scripts\python.exe" -m pip list >> "%O%" 2>&1
echo --- Downloaded models (G:) --- >> "%O%"
dir /s /b "G:\IMAP NeMo\hf\hub\*.nemo" >> "%O%" 2>&1
dir "G:\IMAP NeMo\hf\hub" >> "%O%" 2>&1
echo --- Whisper anywhere? --- >> "%O%"
for %%P in (py python) do %%P -c "import whisper;print('openai-whisper',whisper.__file__)" >> "%O%" 2>&1
for %%P in (py python) do %%P -c "import faster_whisper;print('faster-whisper',faster_whisper.__file__)" >> "%O%" 2>&1
dir /s /b "%USERPROFILE%\.cache\whisper" >> "%O%" 2>&1
dir /b "%USERPROFILE%\.cache\huggingface\hub" >> "%O%" 2>&1
dir /b "%USERPROFILE%\.cache" >> "%O%" 2>&1
echo --- C: biggest folders in user profile (GB) --- >> "%O%"
powershell -NoProfile -Command "Get-ChildItem $env:USERPROFILE -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object { $s=(Get-ChildItem $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum; [pscustomobject]@{Folder=$_.Name;GB=[math]::Round($s/1GB,2)} } | Sort GB -Desc | Select -First 15 | Format-Table -AutoSize" >> "%O%" 2>&1
echo ==== DONE ==== >> "%O%"
