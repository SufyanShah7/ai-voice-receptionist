@echo off
cd /d "%~dp0"
title Switchboard
if not exist node_modules call npm install
node src\server.js
pause
