@echo off
cd /d "%~dp0"
if "%ADMIN_PASSWORD%"=="" set ADMIN_PASSWORD=localdev
if "%PORT%"=="" set PORT=8080
node server.js
