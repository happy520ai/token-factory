@echo off
rem kimi recovery watcher launcher (ASCII only; paths derived from %~dp0)
cd /d "%~dp0.."
"C:\Program Files\nodejs\node.exe" scripts\kimi-recovery-watch.mjs
