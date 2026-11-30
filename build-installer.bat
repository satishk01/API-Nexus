@echo off
REM Build the full NSIS installer (needs Developer Mode or admin to allow symlinks).
echo  Building APINexus installer + portable...
echo.
where node >nul 2>nul
if errorlevel 1 ( echo  ERROR: Node.js not installed. & pause & exit /b 1 )
if exist "%LOCALAPPDATA%\electron-builder\Cache\winCodeSign" (
  echo  Clearing stale winCodeSign cache...
  rmdir /s /q "%LOCALAPPDATA%\electron-builder\Cache\winCodeSign"
)
if not exist node_modules ( call npm install || ( pause & exit /b 1 ) )

REM --- Sync root-level HTML guides into src/renderer (the path the app loads from) ---
if exist "APINexus-User-Guide.html" copy /Y "APINexus-User-Guide.html" "src\renderer\APINexus-User-Guide.html" >nul
if exist "Testing-New-Features-Guide.html" copy /Y "Testing-New-Features-Guide.html" "src\renderer\Testing-New-Features-Guide.html" >nul

call npm run dist:win
if errorlevel 1 (
  echo.
  echo  Installer build failed - likely the symlink/privilege error.
  echo  Turn ON Windows Developer Mode ^(Settings -^> Developer settings^)
  echo  or run this from an Administrator terminal, then retry.
  echo  The portable build ^(build-exe.bat^) does not need any of that.
  pause
  exit /b 1
)
echo.
echo  DONE. See the "release" folder for Setup + Portable exes.
start "" "release"
pause
