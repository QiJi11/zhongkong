@echo off
setlocal
node "%~dp0..\lib\zk.mjs" gemini %*
exit /b %ERRORLEVEL%
