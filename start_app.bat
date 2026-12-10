@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"

if not exist "venv\Scripts\python.exe" (
  echo [INFO] Creating virtual environment...
  py -m venv venv
)

echo [INFO] Installing dependencies...
call venv\Scripts\activate.bat
pip install -r requirements-server.txt

echo [INFO] Starting Poker Rating Server on http://127.0.0.1:8080 ...
uvicorn server:app --host 127.0.0.1 --port 8080

pause
exit /b 0
