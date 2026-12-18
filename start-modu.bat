@echo off
setlocal
chcp 65001 >nul

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0modu-daemon.ps1" start %*
set "EXIT_CODE=%ERRORLEVEL%"

if "%~1"=="" (
    echo %cmdcmdline% | find /i "/c" >nul
    if not errorlevel 1 (
        echo.
        pause
    )
)

exit /b %EXIT_CODE%
