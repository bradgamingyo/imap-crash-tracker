@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
set LOG=%~dp0install_log.txt
echo ==== IMAP NeMo install %date% %time% ==== > "%LOG%"
rem Drive C: is almost full, so the big parts (Python packages, model, caches) go on drive G:.
set BIG=G:\IMAP NeMo
if not exist "%BIG%" mkdir "%BIG%"
if not exist "%BIG%\tmp" mkdir "%BIG%\tmp"
set PIP_CACHE_DIR=%BIG%\pipcache
set TMP=%BIG%\tmp
set TEMP=%BIG%\tmp
set HF_HOME=%BIG%\hf
set NEMO_CACHE_DIR=%BIG%\nemo
set TORCH_HOME=%BIG%\torch
rem Remove the half-finished environment from the first try on drive C:.
if exist "%~dp0venv" rmdir /s /q "%~dp0venv"
echo Installing NVIDIA NeMo for IMAP Crash Tracker. This takes 10-30 minutes. Leave this window open.
echo.
echo --- GPU --- >> "%LOG%"
nvidia-smi --query-gpu=name,driver_version,memory.total,compute_cap --format=csv >> "%LOG%" 2>&1
set CU=cu132
for /f "delims=" %%a in ('nvidia-smi --query-gpu^=compute_cap --format^=csv^,noheader 2^>nul') do set CC=%%a
if defined CC (for /f "tokens=1 delims=." %%m in ("!CC: =!") do if %%m LSS 7 set CU=cu126)
echo CUDA build: !CU! >> "%LOG%"

set PY=
for /f "delims=" %%p in ('py -3.11 -c "import sys;print(sys.executable)" 2^>nul') do set PY=%%p
if not defined PY (
  echo Python 3.11 not found, installing it...
  echo --- installing Python 3.11 --- >> "%LOG%"
  winget install -e --id Python.Python.3.11 --scope user --silent --accept-package-agreements --accept-source-agreements >> "%LOG%" 2>&1
  if exist "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" set PY=%LOCALAPPDATA%\Programs\Python\Python311\python.exe
)
if not defined PY (echo FAILED: no Python 3.11 >> "%LOG%" & echo Python install failed - see install_log.txt & pause & exit /b 1)
echo Python: !PY! >> "%LOG%"

if not exist "%BIG%\venv\Scripts\python.exe" (
  echo Creating environment on drive G:...
  "!PY!" -m venv "%BIG%\venv" >> "%LOG%" 2>&1
)
set VP=%BIG%\venv\Scripts\python.exe
echo Updating pip...
"%VP%" -m pip install --upgrade pip setuptools wheel >> "%LOG%" 2>&1
set PIPX=--resume-retries 50 --timeout 60 --retries 10
echo Installing PyTorch with CUDA (about 3 GB, may take a while)...
echo --- torch --- >> "%LOG%"
for /l %%i in (1,1,4) do (
  "%VP%" -c "import torch" >nul 2>&1 || "%VP%" -m pip install torch torchaudio %PIPX% --index-url https://download.pytorch.org/whl/!CU! >> "%LOG%" 2>&1
)
"%VP%" -m pip freeze | findstr /b /i "torch==" > "%~dp0constraints.txt"
"%VP%" -m pip freeze | findstr /b /i "torchaudio==" >> "%~dp0constraints.txt"
type "%~dp0constraints.txt" >> "%LOG%"
echo Installing NeMo...
echo --- nemo --- >> "%LOG%"
for /l %%i in (1,1,4) do (
  "%VP%" -c "import nemo.collections.asr, av, requests" >nul 2>&1 || "%VP%" -m pip install "nemo_toolkit[asr]" av requests %PIPX% -c "%~dp0constraints.txt" >> "%LOG%" 2>&1
)
echo --- check --- >> "%LOG%"
"%VP%" -c "import torch;print('torch',torch.__version__,'cuda',torch.cuda.is_available(),torch.cuda.get_device_name(0) if torch.cuda.is_available() else '')" >> "%LOG%" 2>&1
echo Downloading the Parakeet speech model and testing it...
echo --- model test --- >> "%LOG%"
if exist "%~dp0sample.mp3" ("%VP%" "%~dp0asr_agent.py" --test "%~dp0sample.mp3" >> "%LOG%" 2>&1) else ("%VP%" -c "import nemo.collections.asr as a;a.models.ASRModel.from_pretrained('nvidia/parakeet-tdt-0.6b-v2');print('model ok')" >> "%LOG%" 2>&1)
echo --- startup --- >> "%LOG%"
set STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup
copy /y "%~dp0IMAP NeMo transcriber.vbs" "%STARTUP%\IMAP NeMo transcriber.vbs" >> "%LOG%" 2>&1
echo ==== DONE ==== >> "%LOG%"
echo.
echo Done. Starting the transcriber in the background...
wscript "%~dp0IMAP NeMo transcriber.vbs"
echo It will also start by itself whenever you log in to Windows.
timeout /t 15
