@echo off
cd /d "%~dp0"

echo [%date% %time%] Starting Vicidial services...

:: Kill any existing processes
taskkill /F /IM node.exe /FI "WINDOWTITLE eq vicidial-proxy" 2>nul
taskkill /F /IM cloudflared.exe 2>nul

:: Start PM2 with ecosystem
pm2 start ecosystem.config.js --env production
pm2 save

echo [%date% %time%] Vicidial services started.
