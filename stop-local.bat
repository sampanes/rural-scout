@echo off
rem Stops the server started by serve-local.bat: by window title, then anything still listening on 8123.
taskkill /FI "WINDOWTITLE eq rural-scout-dev*" /T /F >nul 2>&1
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /R /C:":8123 .*LISTENING"') do taskkill /PID %%p /T /F >nul 2>&1
echo [OK] rural-scout-dev stopped
