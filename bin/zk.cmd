@echo off
setlocal
node "%~dp0..\lib\zk.mjs" %*
exit /b %ERRORLEVEL%
