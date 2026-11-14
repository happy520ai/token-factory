@echo off
rem Coding Hub boot entry, invoked by scheduled task CodingHub-Autostart.
rem ASCII only on purpose: cmd.exe reads .cmd in the OEM codepage (936 here),
rem so any non-ASCII text in this file would be misparsed as commands. The
rem Chinese in the real path is handled through %~dp0, never typed here.
setlocal
cd /d "%~dp0.."
set "LOG=%~dp0..\data\logs\autostart.log"

rem Rotate the launcher log past 1 MB so it cannot grow forever.
for %%A in ("%LOG%") do if not "%%~zA"=="" if %%~zA GTR 1048576 move /y "%LOG%" "%LOG%.1" >nul 2>&1

rem Single-instance guard: if 8480 is already listening, do not start a second
rem platform (it would die on EADDRINUSE and could orphan the engines).
netstat -ano | findstr /R /C:":8480 .*LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo [%date% %time%] already listening on 8480, skip>>"%LOG%"
  exit /b 0
)

echo [%date% %time%] starting Coding Hub>>"%LOG%"
"C:\Program Files\nodejs\node.exe" --import tsx apps\server\src\main.ts >>"%LOG%" 2>&1
echo [%date% %time%] Coding Hub exited code=%errorlevel%>>"%LOG%"
exit /b %errorlevel%
