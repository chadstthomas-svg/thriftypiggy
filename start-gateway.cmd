@echo off
setlocal
cd /d "%~dp0"
node --env-file=.env server.mjs
