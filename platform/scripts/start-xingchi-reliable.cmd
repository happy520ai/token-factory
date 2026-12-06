@echo off
rem Loopback Xingchi recovery gateway. Keep the main platform running untouched.
setlocal
cd /d "%~dp0.."
netstat -ano | findstr /R /C:":8481 .*LISTENING" >nul 2>&1
if not errorlevel 1 exit /b 0
"C:\Program Files\nodejs\node.exe" --import tsx scripts\xingchi-reliable.ts
exit /b %errorlevel%
