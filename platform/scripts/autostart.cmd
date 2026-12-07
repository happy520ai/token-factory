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

rem Start the independent recovery front relay before the main single-instance guard.
rem It must also start when the main platform is already running.
"C:\Program Files\nodejs\node.exe" "%~dp0ensure-xingchi-reliable.mjs" >>"%LOG%" 2>&1

rem AWS Quick pool retired 2026-11-25: the account was disabled in the engine
rem (custom-provider-REDACTED / custom-acct-REDACTED) and its Chrome profiles and
rem ws-adapter (8796) no longer need to start at boot. Re-add the ensure call
rem below only after re-enabling that account in the agent2api store.
rem "C:\Program Files\nodejs\node.exe" "D:\awsquick-pool\ensure-awsquick.mjs" >>"%LOG%" 2>&1

rem ModelBest OCR proxy (8795): nothing else starts it, and without it
rem pool/modelbest-ocr-jev / pool/MiniCPM5-2B answer 502 (tcp 10061). The
rem ensure script is ASCII-safe; the pool path with non-ASCII characters lives
rem inside the .mjs so cmd never has to read it.
"C:\Program Files\nodejs\node.exe" "%~dp0ensure-modelbest-8795.mjs" >>"%LOG%" 2>&1

rem Outbound proxy for GitHub raw / overseas fetches: set DEAL_PROXY only when
rem the local v2rayN port is listening, so a dead proxy never blocks fetching.
rem net.ts reads DEAL_PROXY at boot and falls back to direct connect if it fails.
netstat -ano | findstr /R /C:":10808 .*LISTENING" >nul 2>&1
if not errorlevel 1 set "DEAL_PROXY=http://127.0.0.1:10808"

rem Phone pairing: scan a QR to sign in without pasting the admin token.
rem Safe to leave on: the LAN listener opens lazily only after someone clicks
rem "generate QR" on this machine, and it closes again when the QR expires.
rem Set to 0 to disable it on this machine.
set "PLATFORM_PAIRING=1"

rem Single-instance guard: if 8480 is already listening, do not start a second
rem platform (it would die on EADDRINUSE and could orphan the engines).
netstat -ano | findstr /R /C:":8480 .*LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo [%date% %time%] already listening on 8480, skip>>"%LOG%"
  exit /b 0
)

rem Xingchi check-in was removed on 2026-11-21: the site disabled all four
rem accounts (`user is not active`, then REFRESH_TOKEN_INVALID), so the
rem provider and its keys were deleted. Re-add the call here only after
rem accounts.json holds live refresh tokens again.

echo [%date% %time%] starting Coding Hub>>"%LOG%"
"C:\Program Files\nodejs\node.exe" --max-old-space-size=3072 --import tsx apps\server\src\main.js >>"%LOG%" 2>&1
echo [%date% %time%] Coding Hub exited code=%errorlevel%>>"%LOG%"
exit /b %errorlevel%
