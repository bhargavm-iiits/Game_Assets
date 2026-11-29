@echo off
rem Creates the missing GLB / OBJ / FBX downloads for every asset using the portable Blender in .tools (headless).
rem Safe to re-run: formats that already exist are skipped. Close the MyAssets server window first for best performance.
set PATH=%~dp0.tools\node-v26.13.1-win-x64;%PATH%
cd /d %~dp0
node src\cli\convert.ts %*
pause
