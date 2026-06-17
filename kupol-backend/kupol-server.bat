@echo off
title Sanity - backend
cd /d "%~dp0"

echo ============================================
echo   Sanity - backend server
echo ============================================
echo.

REM Always read the freshest keys from the persistent USER env (registry).
REM Clear any inherited (possibly stale) values first so they cannot leak through.
REM GEMINI_API_KEYS = pool of comma-separated keys; GEMINI_API_KEY = single fallback.
set "GEMINI_API_KEYS="
set "GEMINI_API_KEY="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('GEMINI_API_KEYS','User')"`) do set "GEMINI_API_KEYS=%%i"
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('GEMINI_API_KEY','User')"`) do set "GEMINI_API_KEY=%%i"

if "%GEMINI_API_KEYS%%GEMINI_API_KEY%"=="" (
  echo [ERROR] No Gemini keys found.
  echo Create free keys at https://aistudio.google.com/apikey
  echo then add a user environment variable GEMINI_API_KEYS with comma-separated keys:
  echo    setx GEMINI_API_KEYS "key1,key2,key3,key4,key5"
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [Sanity] First run: installing dependencies...
  call npm install
  if errorlevel 1 (
    echo.
    echo [ERROR] npm install failed. Check Node.js/npm installation, then try again.
    echo If node_modules already exists, this script starts with node directly.
    echo.
    pause
    exit /b 1
  )
)

REM --- Local SearXNG (web search) container: starts with this window, stops on exit ---
REM Rotation (if configured in searxng\settings.yml) stays INSIDE SearXNG and only affects
REM search engines. AI sites (Gemini/Claude/ChatGPT) keep your fixed VPN IP - they never
REM go through SearXNG. If Docker is missing or the container fails, search is simply off
REM (Wikipedia is still used) and the server still starts.
set "SEARXNG_URLS="
where docker >nul 2>&1
if errorlevel 1 goto :nosearx
echo [Sanity] Starting local SearXNG container (first run downloads the image)...
docker rm -f sanity-searxng >nul 2>&1
docker run -d --rm --name sanity-searxng -p 8080:8080 -v "%~dp0searxng:/etc/searxng" searxng/searxng
if errorlevel 1 goto :searxfail
set "SEARXNG_URLS=http://localhost:8080"
echo [Sanity] Waiting for SearXNG to warm up (~10-20s)...
powershell -NoProfile -Command "for($i=0;$i -lt 25;$i++){try{$r=Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:8080/' -TimeoutSec 2; if($r.StatusCode -eq 200){exit 0}}catch{}; Start-Sleep -Seconds 1}"
echo [Sanity] SearXNG ready at http://localhost:8080
goto :searxdone
:searxfail
echo [Sanity] Could not start SearXNG - web search disabled (Wikipedia still used).
goto :searxdone
:nosearx
echo [Sanity] Docker not found - web search disabled (Wikipedia still used).
:searxdone
echo.

echo [Sanity] Keys loaded. Starting server at http://localhost:8787
echo [Sanity] Keep this window open while you use the extension.
echo [Sanity] Close it (or press Ctrl+C) to stop the server.
echo.
node server.js

echo.
echo [Sanity] Stopping SearXNG container...
docker rm -f sanity-searxng >nul 2>&1
echo [Sanity] Server stopped.
pause
