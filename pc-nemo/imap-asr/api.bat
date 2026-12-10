@echo off
cd /d "%~dp0"
echo IMAP speech model running at http://127.0.0.1:5078 (this PC only). Close this window to stop it.
"%~dp0env\Scripts\python.exe" scripts\api_server.py
