@echo off
rem Daily model catalog refresh + cold-account revival for Coding Hub.
rem Kept as a thin wrapper so Task Scheduler never carries a non-ASCII command line.
cd /d "%~dp0.."
node scripts\daily-model-sync.mjs >> data\logs\model-sync-cron.log 2>&1
