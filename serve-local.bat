@echo off
rem Serves this folder at http://localhost:8123 for local testing (the page's ES modules do not load
rem from file://). Runs in a minimized window titled rural-scout-dev; a second run replaces the first.
rem   Stop:        stop-local.bat
rem   Running?     netstat -ano | findstr :8123
rem Without a key the map and drive times are skipped; run fill-local-key.sh first to get them, and
rem revert-local-key.sh before committing.
setlocal
set PORT=8123
call "%~dp0stop-local.bat" >nul 2>&1
start "rural-scout-dev" /min /d "%~dp0" python -m http.server %PORT% --bind 127.0.0.1
echo [OK] rural-scout-dev on http://localhost:%PORT%/   stop: stop-local.bat
