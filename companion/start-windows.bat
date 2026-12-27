@echo off
title Z-Operator Local Download Bridge
echo =========================================================
echo   Starting Z-Operator Local Download Bridge
echo   Target: http://127.0.0.1:47821 (localhost only)
echo =========================================================
where node >nul 2>nul
if %errorlevel% neq 0 (
  echo.
  echo ERROR: Node.js is not installed or not in PATH.
  echo Install Node.js 18+ from https://nodejs.org/ and run this file again.
  echo.
  pause
  exit /b 1
)
for /f "delims=" %%v in ('node -v') do set NODE_VER=%%v
echo Detected Node.js %NODE_VER%
if not exist "%~dp0z-operator-bridge.mjs" (
  echo.
  echo ERROR: z-operator-bridge.mjs was not found in the same folder as start-windows.bat.
  echo Put both downloaded files in the same folder and try again.
  echo.
  pause
  exit /b 1
)
node "%~dp0z-operator-bridge.mjs" %*
echo.
echo Companion stopped.
pause
