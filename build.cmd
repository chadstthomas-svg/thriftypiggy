@echo off
setlocal
cd /d "%~dp0"
rem Builds the dashboard, the app, the document reader and the installer. Needs Node.js 22 or later and the .NET SDK (10 or later).
node tools\build.mjs %*
