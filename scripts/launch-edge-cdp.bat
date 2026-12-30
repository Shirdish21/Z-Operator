@echo off
setlocal

REM Z-Operator Safe Microsoft Edge CDP Companion Launcher (Windows)
REM ---------------------------------------------------------------
REM - Binds remote debugging strictly to loopback (127.0.0.1:9222).
REM - Never terminates existing Edge processes.
REM - Never modifies or copies your default personal Edge profile cookies/tokens.
REM - Uses a dedicated persistent Edge profile directory so logins stay preserved
REM   across Z-Operator tasks without risking profile corruption or lock conflicts.

set "PORT=%ZOP_EDGE_CDP_PORT%"
if "%PORT%"=="" set "PORT=9222"

set "PROFILE_DIR=%ZOP_EDGE_PROFILE_DIR%"
if "%PROFILE_DIR%"=="" set "PROFILE_DIR=%LOCALAPPDATA%\Z-Operator\EdgeProfile"

set "EDGE_EXE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EDGE_EXE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if "%EDGE_EXE%"=="" if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EDGE_EXE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if "%EDGE_EXE%"=="" if exist "%LOCALAPPDATA%\Microsoft\Edge\Application\msedge.exe" set "EDGE_EXE=%LOCALAPPDATA%\Microsoft\Edge\Application\msedge.exe"

if "%EDGE_EXE%"=="" (
  echo [Z-Operator] Microsoft Edge executable was not found in standard locations.
  echo Install Microsoft Edge and try again.
  exit /b 1
)

if not exist "%PROFILE_DIR%" mkdir "%PROFILE_DIR%"

echo [Z-Operator] Launching Microsoft Edge with loopback CDP on 127.0.0.1:%PORT%
echo [Z-Operator] Profile directory: %PROFILE_DIR%
echo [Z-Operator] Sign in manually to any websites you want Z-Operator to reuse.
start "" "%EDGE_EXE%" --remote-debugging-port=%PORT% --remote-debugging-address=127.0.0.1 --user-data-dir="%PROFILE_DIR%" --no-first-run

echo [Z-Operator] Edge launched. Return to Z-Operator and select "My Microsoft Edge".
exit /b 0
