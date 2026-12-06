@echo off
rem 星驰出口健康巡检 + 自动修复，由计划任务 CodingHub-XingchiEgressGuard 触发。
rem ASCII only: cmd.exe reads .cmd in the OEM codepage, so non-ASCII here would
rem be misparsed as commands. The Chinese in the real path comes through %~dp0.
rem
rem 为什么需要（2026-12-03 事故）：
rem   238 把 key 全部有效、直连 200/4s，但 Clash 把 xingchiapi.com 匹配到已死的
rem   「三毛机场2.0」节点，每个请求挂 303 秒。节点死亡到用户察觉隔了 1.5 小时。
rem   这个巡检把发现时间压到分钟级，并在确认是出口问题后自动切走死节点。
rem
rem 退出码：0 健康；1 出口故障（已尝试自动修复）；2 脚本错误。

setlocal
cd /d "%~dp0.."
set "LOG=%~dp0..\data\logs\xingchi-egress-cron.log"

rem Rotate past 1 MB so the launcher log cannot grow forever.
for %%A in ("%LOG%") do if not "%%~zA"=="" if %%~zA GTR 1048576 move /y "%LOG%" "%LOG%.1" >nul 2>&1

echo [%date% %time%] running xingchi egress guard>>"%LOG%"
"C:\Program Files\nodejs\node.exe" "%~dp0xingchi-egress-guard.mjs" >>"%LOG%" 2>&1
echo [%date% %time%] egress guard exit=%errorlevel%>>"%LOG%"
exit /b %errorlevel%
