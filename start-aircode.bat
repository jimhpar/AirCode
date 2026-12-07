@echo off
setlocal
set ELECTRON_RUN_AS_NODE=
cd /d "%~dp0"
call corepack yarn --cwd applications\electron start
if errorlevel 1 pause
