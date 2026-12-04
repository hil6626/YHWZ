@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%PORT%"=="" set PORT=8080
echo ============================================
echo   Yunlan CMS
echo   http://localhost:%PORT%
echo   Admin: http://localhost:%PORT%/admin
echo ============================================
node --no-warnings=ExperimentalWarning server.js
pause