@echo off
cd /d "%~dp0"
echo Starting wrongbook server...
echo.
echo   Open: http://localhost:5178
echo   Keep this window open while using it.
echo.
node serve.js
pause
