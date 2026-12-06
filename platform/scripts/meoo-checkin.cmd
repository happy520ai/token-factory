@echo off
rem Meoo daily-points patrol, invoked by scheduled task Meoo-Daily-Checkin
chcp 65001 >nul
setlocal
set LOG=%~dp0..\data\logs\meoo-checkin.log
echo [%date% %time%] ---- run ---- >> "%LOG%"
"C:\Program Files\nodejs\node.exe" "%~dp0meoo-checkin.mjs" >> "%LOG%" 2>&1
endlocal
