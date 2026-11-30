@echo off
REM ============================================
REM  APINexus - Windows build (portable .exe)
REM  Avoids the winCodeSign symlink error by
REM  building the portable target + clearing cache.
REM ============================================
echo.
echo  Building APINexus portable executable...
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo  ERROR: Node.js is not installed.
  echo  Download the LTS installer from https://nodejs.org and try again.
  echo.
  pause
  exit /b 1
)

REM --- clear any broken electron-builder signing cache (the usual culprit) ---
if exist "%LOCALAPPDATA%\electron-builder\Cache\winCodeSign" (
  echo  Clearing stale winCodeSign cache...
  rmdir /s /q "%LOCALAPPDATA%\electron-builder\Cache\winCodeSign"
)

if not exist node_modules (
  echo  Installing dependencies ^(first run only, ~250MB^)...
  call npm install
  if errorlevel 1 (
    echo.
    echo  npm install failed. See messages above.
    pause
    exit /b 1
  )
)

echo  Packaging portable exe...

REM --- Sync root-level HTML guides into src/renderer (the path the app loads from) ---
if exist "APINexus-User-Guide.html" copy /Y "APINexus-User-Guide.html" "src\renderer\APINexus-User-Guide.html" >nul
if exist "Testing-New-Features-Guide.html" copy /Y "Testing-New-Features-Guide.html" "src\renderer\Testing-New-Features-Guide.html" >nul

call npm run dist:portable
if errorlevel 1 (
  echo.
  echo  Portable build failed. Check the error output above, then retry.
  pause
  exit /b 1
)

echo.
echo  ============================================
echo   DONE. Your distributable is in the "release" folder:
echo     release\APINexus-Portable-1.0.0.exe
echo   Share that single file - no install needed.
echo  ============================================
echo.
start "" "release"
pause
