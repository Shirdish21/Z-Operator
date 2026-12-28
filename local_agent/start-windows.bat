@echo off
title Z-Operator Windows Local Computer Agent
cd /d "%~dp0"
echo =========================================================
echo   Starting Z-Operator Windows Local Computer Agent
echo   Bind: http://127.0.0.1:47825 (loopback only)
echo =========================================================

where python >nul 2>nul
if %errorlevel% neq 0 (
  echo.
  echo ERROR: Python 3.11+ was not found in PATH.
  echo Install Python from https://www.python.org/downloads/ and re-run.
  echo.
  pause
  exit /b 1
)

if not exist ".venv\Scripts\python.exe" (
  echo Creating virtual environment in local_agent\.venv ...
  python -m venv .venv
  if %errorlevel% neq 0 (
    echo ERROR: Failed to create Python virtual environment.
    pause
    exit /b 1
  )
)

echo Installing / verifying local Python dependencies ...
".venv\Scripts\python.exe" -m pip install --upgrade pip >nul
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if %errorlevel% neq 0 (
  echo ERROR: Failed to install Python dependencies from requirements.txt.
  pause
  exit /b 1
)

if not exist ".env" (
  echo.
  echo WARNING: local_agent\.env not found.
  echo Copy .env.example to .env and set ZOP_LOCAL_AGENT_TOKEN to match Z-Operator's .env.
  echo.
)

".venv\Scripts\python.exe" -m uvicorn agent_server:app --host 127.0.0.1 --port 47825
echo.
echo Local Computer Agent stopped.
pause
