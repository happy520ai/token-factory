@echo off
rem Ensure the AWS Quick WS-to-OpenAI adapter is running.
rem ASCII only: cmd.exe reads .cmd in the OEM codepage (936 here).
rem Credentials live in D:\awsquick-pool\bridge\<account>.json (exported once
rem while logged in via awsquick-bridge.mjs + capture-mbtc.mjs). Adding an
rem account = dropping another bridge JSON in; the adapter hot-reloads it.
rem No browser needs to stay running for chat requests.
setlocal
set "POOL=D:\awsquick-pool"
set "LOG=%POOL%\ensure.log"

netstat -ano | findstr /R /C:":8796 .*LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo [%date% %time%] awsquick adapter already listening on 8796>>"%LOG%"
  goto :eof
)

start "" /B "C:\Program Files\nodejs\node.exe" "%POOL%\ws-adapter.mjs" >>"%POOL%\ws-adapter.log" 2>&1
echo [%date% %time%] started awsquick ws-adapter 8796>>"%LOG%"
