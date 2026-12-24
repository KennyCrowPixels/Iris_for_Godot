@echo off
REM Iris-Ship-Windows.bat — one-click Windows installer/updater.
REM Builds iris-ship.exe if missing, then runs `iris-ship.exe install --local`.
setlocal
cd /d "%~dp0"

if not exist "target\release\iris-ship.exe" (
  echo ^> iris-ship.exe missing - building (release)...
  call cargo build --release
  if errorlevel 1 (
    echo BUILD FAILED
    pause
    exit /b 1
  )
)

echo ^> iris-ship.exe install --local
"target\release\iris-ship.exe" install --local
if errorlevel 1 (
  echo INSTALL FAILED
  pause
  exit /b 1
)
endlocal
