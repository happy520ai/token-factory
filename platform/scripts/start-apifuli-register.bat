@echo off
chcp 65001 >nul
setlocal

rem 启动器：双击运行，依次输入邮箱和密码，自动注册 1 个账号
rem 密钥追加到桌面 apifullkey，账号凭据存入 F:\apifuli-accounts\credentials

cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本：https://nodejs.org/
  pause
  exit /b 1
)

echo.
echo === apifuli 自动注册（每次 1 个账号 / 1 把密钥）===
echo.
set /p "EMAIL=请输入邮箱: "
if "%EMAIL%"=="" (
  echo [错误] 邮箱不能为空。
  pause
  exit /b 1
)

set /p "PASSWORD=请输入密码: "
if "%PASSWORD%"=="" (
  echo [错误] 密码不能为空。
  pause
  exit /b 1
)

echo.
echo 正在注册 ...
echo.

node scripts\apifuli-register-once.mjs --email="%EMAIL%" --password="%PASSWORD%"
set "CODE=%ERRORLEVEL%"

echo.
if "%CODE%"=="0" (
  echo [完成] 密钥已追加到桌面 apifullkey
  echo [完成] 账号凭据已存入 F:\apifuli-accounts\credentials
) else if "%CODE%"=="2" (
  echo [错误] 参数缺失。
) else (
  echo [失败] 退出码 %CODE%。若提示 429，说明被站点限流，请稍后再试。
)

echo.
pause
exit /b %CODE%
