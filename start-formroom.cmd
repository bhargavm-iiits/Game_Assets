@echo off
rem Starts MyAssets at http://localhost:3000 using the portable Node in .tools (no system install needed).
set PATH=%~dp0.tools\node-v26.13.1-win-x64;%PATH%
cd /d %~dp0
if not exist public\js\main.js call npm run build:client
node src\server\index.ts
pause
