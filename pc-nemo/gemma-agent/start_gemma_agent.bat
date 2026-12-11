@echo off
rem Starts Ollama (Gemma 4 E4B) and the Gemma shadow agent. Close this window to stop both.
cd /d "%~dp0"
set OLLAMA_MODELS=G:\IMAP NeMo\ollama\models
set TMP=G:\IMAP NeMo\tmp
set TEMP=G:\IMAP NeMo\tmp
set PYTHONIOENCODING=utf-8
tasklist /fi "imagename eq ollama.exe" | find /i "ollama.exe" > nul || start "" /b "G:\IMAP NeMo\ollama\ollama.exe" serve >> "%~dp0ollama_log.txt" 2>&1
timeout /t 8 > nul
echo Gemma shadow agent running (shadow mode: nothing live uses its readings). Close this window to stop it.
"G:\IMAP NeMo\imap-asr\env\Scripts\python.exe" -u "%~dp0gemma_agent.py"
taskkill /f /im ollama.exe > nul 2>&1
