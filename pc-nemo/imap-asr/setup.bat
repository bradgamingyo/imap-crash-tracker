@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
if not exist logs mkdir logs
if not exist reports mkdir reports
set LOG=%~dp0logs\setup_log.txt
echo ==== IMAP ASR setup %date% %time% ==== > "%LOG%"
rem Everything big stays on drive G: (C: is full). The earlier "G:\IMAP NeMo\venv" is left untouched.
set TMP=G:\IMAP NeMo\tmp
set TEMP=G:\IMAP NeMo\tmp
set PIP_CACHE_DIR=G:\IMAP NeMo\pipcache
set HF_HOME=%~dp0models\hf
set NEMO_CACHE_DIR=%~dp0models\nemo_cache
set PY=%LOCALAPPDATA%\Programs\Python\Python311\python.exe
if not exist "%~dp0env\Scripts\python.exe" (
  echo Creating the project environment...
  "%PY%" -m venv "%~dp0env" >> "%LOG%" 2>&1
)
set VP=%~dp0env\Scripts\python.exe
set PIPX=--resume-retries 50 --timeout 60 --retries 10
echo Installing packages (uses the download cache from the earlier NeMo install)...
"%VP%" -m pip install --upgrade pip setuptools wheel >> "%LOG%" 2>&1
for /l %%i in (1,1,3) do (
  "%VP%" -c "import torch" >nul 2>&1 || "%VP%" -m pip install torch==2.15.0 torchaudio %PIPX% --index-url https://download.pytorch.org/whl/cu132 >> "%LOG%" 2>&1
)
"%VP%" -m pip freeze | findstr /b /i "torch==" > "%~dp0logs\constraints.txt"
for /l %%i in (1,1,3) do (
  "%VP%" -c "import nemo.collections.asr, av, jiwer, transformers, flask, soundfile" >nul 2>&1 || "%VP%" -m pip install "nemo_toolkit[asr]==3.0.0" av requests jiwer soundfile transformers accelerate flask %PIPX% -c "%~dp0logs\constraints.txt" >> "%LOG%" 2>&1
)
echo --- versions --- >> "%LOG%"
"%VP%" -c "import torch,nemo,transformers;print('torch',torch.__version__,'cuda',torch.cuda.is_available(),'nemo',nemo.__version__,'transformers',transformers.__version__)" >> "%LOG%" 2>&1
"%VP%" -m pip freeze > "%~dp0logs\pip_freeze.txt"
echo Downloading and inspecting the NeMo checkpoints...
"%VP%" "%~dp0scripts\check_models.py" >> "%LOG%" 2>&1
echo Saving this week's IMAP radio clips (originals are never changed)...
"%VP%" "%~dp0scripts\collect.py" >> "%LOG%" 2>&1
echo ==== DONE ==== >> "%LOG%"
echo Done. See reports\ and logs\.
timeout /t 15
