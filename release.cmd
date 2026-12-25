@echo off
rem Tests this project, then pushes it with a version tag to the public project named in package.json. GitHub builds the release from that.
cd /d "%~dp0"
node tools\ship.mjs --release
if not defined CI pause
