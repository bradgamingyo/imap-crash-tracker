@echo off
wmic process where "commandline like '%%gemma_agent.py%%' and name like 'python%%'" call terminate > nul 2>&1
taskkill /f /im ollama.exe > nul 2>&1
echo Gemma shadow agent stopped.
timeout /t 3
