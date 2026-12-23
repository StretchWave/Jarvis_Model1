@echo off
title JARVIS Personal AI Assistant
cd /d "%~dp0"
echo ===============================================================
echo            JARVIS Personal AI Assistant Starting...
echo ===============================================================
call npm run desktop:dev
pause
