@echo off
title AnimeSub Studio
cd /d "%~dp0"
echo Starting AnimeSub Studio Web UI...
node src/cli.ts serve --open
if errorlevel 1 pause
