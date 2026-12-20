@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0win\install.ps1" %*
exit /b %ERRORLEVEL%
