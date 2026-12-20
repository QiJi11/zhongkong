@echo off
setlocal
node "%~dp0..\lib\zk.mjs" codex %*
exit /b %ERRORLEVEL%
