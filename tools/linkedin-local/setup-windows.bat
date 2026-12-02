@echo off
cd /d "%~dp0"
if not exist config.json copy config.example.json config.json && notepad config.json
py -3 linkedin_local.py login
pause
