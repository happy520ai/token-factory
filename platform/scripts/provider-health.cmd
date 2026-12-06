@echo off
rem Provider health check, invoked by scheduled task CodingHub-ProviderHealth.
rem ASCII only: cmd.exe reads .cmd in the OEM codepage, so non-ASCII here would
rem be misparsed as commands. Chinese paths come through %~dp0, never typed.
setlocal
cd /d "%~dp0.."
set "LOG=%~dp0..\data\logs\provider-health-cron.log"

rem Rotate past 1 MB so the launcher log cannot grow forever.
for %%A in ("%LOG%") do if not "%%~zA"=="" if %%~zA GTR 1048576 move /y "%LOG%" "%LOG%.1" >nul 2>&1

rem If the platform is not listening there is nothing to probe; the script would
rem exit 2 with "platform not started". Skip quietly instead of a false alarm.
netstat -ano | findstr /R /C:":8480 .*LISTENING" >nul 2>&1
if errorlevel 1 (
  echo [%date% %time%] platform not listening on 8480, skip health check>>"%LOG%"
  exit /b 0
)

echo [%date% %time%] running provider health check>>"%LOG%"
"C:\Program Files\nodejs\node.exe" "%~dp0provider-health.mjs" --quiet >>"%LOG%" 2>&1
set "CODE=%errorlevel%"
echo [%date% %time%] provider health check exited code=%CODE%>>"%LOG%"
exit /b %CODE%
