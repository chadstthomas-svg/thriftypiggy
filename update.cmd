@echo off
rem Tests and builds this project, then installs it over the running ThriftyPiggy.
cd /d "%~dp0"
node tools\ship.mjs
if not defined CI pause
