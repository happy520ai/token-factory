@echo off
rem Raccoon daily token refresh, invoked by scheduled task Raccoon-Daily-Refresh
chcp 65001 >nul
setlocal
set LOG=%~dp0..\data\logs\raccoon-refresh.log
echo [%date% %time%] ---- run ---- >> "%LOG%"
"C:\Program Files\nodejs\node.exe" "%~dp0raccoon-refresh-all.mjs" >> "%LOG%" 2>&1
endlocal
