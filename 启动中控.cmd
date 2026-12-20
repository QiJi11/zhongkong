@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0win\start.ps1" %*
exit /b %ERRORLEVEL%
