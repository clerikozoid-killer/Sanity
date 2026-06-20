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

REM ============================================================
REM   Docker bootstrap
REM   Make sure Docker is INSTALLED and the engine is RUNNING
REM   before we try to launch any container. Sets DOCKER_OK=1 on
REM   success; on failure the server still starts without the
REM   optional containers (Wikipedia / subtitles fallbacks).
REM ============================================================
set "DOCKER_OK="
call :ensure_docker && set "DOCKER_OK=1"
if not defined DOCKER_OK echo [Sanity] Docker unavailable - optional containers disabled, server still starts.
echo.

REM --- Local SearXNG (web search) container: starts with this window, stops on exit ---
REM Rotation (if configured in searxng\settings.yml) stays INSIDE SearXNG and only affects
REM search engines. AI sites (Gemini/Claude/ChatGPT) keep your fixed VPN IP - they never
REM go through SearXNG. If Docker is missing or the container fails, search is simply off
REM (Wikipedia is still used) and the server still starts.
set "SEARXNG_URLS="
if not defined DOCKER_OK goto :nosearx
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
echo [Sanity] Docker not available - web search disabled (Wikipedia still used).
:searxdone
echo.

REM --- Local transcriber (yt-dlp + faster-whisper) container: reliable transcripts for video ---
REM Primary source of video transcript: no dependency on YouTube subtitles, private, zero Gemini
REM quota, with timestamps used as chunk boundaries. If Docker is missing or the build/run fails,
REM the server still starts and falls back to subtitles -> Gemini video view.
set "KUPOL_TRANSCRIBER_URL="
if not defined DOCKER_OK goto :notranscriber
docker rm -f sanity-transcriber >nul 2>&1
REM NVIDIA GPU present -> build/run CUDA image with --gpus all (much faster, allows bigger model).
set "TR_GPU="
where nvidia-smi >nul 2>&1 && set "TR_GPU=1"
if not defined TR_GPU goto :transcribercpu
echo [Sanity] NVIDIA GPU detected - building GPU transcriber (first run downloads CUDA image + model)...
docker build -f "%~dp0..\kupol-transcriber\Dockerfile.gpu" -t sanity-transcriber "%~dp0..\kupol-transcriber" >nul 2>&1
if errorlevel 1 goto :transcribercpu
docker run -d --rm --name sanity-transcriber --gpus all -p 8099:8099 -v sanity-whisper-cache:/root/.cache sanity-transcriber >nul 2>&1
if errorlevel 1 goto :transcribercpu
goto :transcriberup
:transcribercpu
echo [Sanity] Building/starting CPU transcriber (first run downloads image + Whisper model)...
docker rm -f sanity-transcriber >nul 2>&1
docker build -t sanity-transcriber "%~dp0..\kupol-transcriber" >nul 2>&1
if errorlevel 1 goto :transcriberfail
docker run -d --rm --name sanity-transcriber -e WHISPER_BEAM_SIZE=1 -p 8099:8099 -v sanity-whisper-cache:/root/.cache sanity-transcriber >nul 2>&1
if errorlevel 1 goto :transcriberfail
:transcriberup
set "KUPOL_TRANSCRIBER_URL=http://localhost:8099"
echo [Sanity] Waiting for transcriber to warm up...
powershell -NoProfile -Command "for($i=0;$i -lt 30;$i++){try{$r=Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:8099/' -TimeoutSec 2; if($r.StatusCode -eq 200){exit 0}}catch{}; Start-Sleep -Seconds 1}"
echo [Sanity] Transcriber ready at http://localhost:8099
goto :transcriberdone
:transcriberfail
echo [Sanity] Could not start transcriber - falling back to subtitles / Gemini video view.
goto :transcriberdone
:notranscriber
echo [Sanity] Docker not available - transcriber disabled (subtitles / Gemini video view used).
:transcriberdone
echo.

REM --- Public access tunnel (Cloudflare quick tunnel) ------------------------
REM Opt-in: set SANITY_PUBLIC_TUNNEL=1 to expose the backend on a temporary,
REM free HTTPS URL (*.trycloudflare.com), no Cloudflare account needed.
REM HARD REQUIREMENT: SANITY_ACCESS_TOKENS must be set, otherwise anyone with
REM the URL can spend your Gemini quota. We refuse to open a public tunnel
REM without tokens.
if /i not "%SANITY_PUBLIC_TUNNEL%"=="1" goto :tunneldone
if not defined DOCKER_OK (
  echo [Sanity] Public tunnel requested but Docker is unavailable - skipping.
  goto :tunneldone
)
if "%SANITY_ACCESS_TOKENS%"=="" (
  echo [WARN] SANITY_PUBLIC_TUNNEL=1 but SANITY_ACCESS_TOKENS is empty.
  echo        Refusing to expose an UNAUTHENTICATED backend to the internet.
  echo        Set a token first, e.g.:
  echo            setx SANITY_ACCESS_TOKENS "myclient:put-a-long-random-secret-here"
  echo        then re-run this script.
  goto :tunneldone
)
echo [Sanity] Opening Cloudflare quick tunnel (temporary public HTTPS URL)...
docker rm -f sanity-tunnel >nul 2>&1
docker run -d --rm --name sanity-tunnel cloudflare/cloudflared:latest tunnel --no-autoupdate --url http://host.docker.internal:8787 >nul 2>&1
if errorlevel 1 (
  echo [Sanity] Could not start the tunnel container - continuing local-only.
  goto :tunneldone
)
echo [Sanity] Waiting for the public URL...
powershell -NoProfile -Command "$u=$null; for($i=0;$i -lt 30;$i++){ $log = (docker logs sanity-tunnel 2>&1 | Out-String); $m=[regex]::Match($log,'https://[a-z0-9-]+\.trycloudflare\.com'); if($m.Success){ $u=$m.Value; break }; Start-Sleep -Seconds 1 }; if($u){ Write-Host ''; Write-Host ('  ==> PUBLIC URL: '+$u) -ForegroundColor Green; Write-Host '      Clients must send:  Authorization: Bearer <your-token>'; Write-Host '' } else { Write-Host '  Tunnel URL not detected yet. Check it with:  docker logs sanity-tunnel' }"
:tunneldone
echo.

echo [Sanity] Keys loaded. Starting server at http://localhost:8787
echo [Sanity] Keep this window open while you use the extension.
echo [Sanity] Close it (or press Ctrl+C) to stop the server.
echo.
node server.js

echo.
echo [Sanity] Stopping containers...
docker rm -f sanity-searxng >nul 2>&1
docker rm -f sanity-transcriber >nul 2>&1
docker rm -f sanity-tunnel >nul 2>&1
echo [Sanity] Server stopped.
pause
exit /b 0

REM ============================================================
REM   :ensure_docker
REM   Returns 0 if the Docker engine is ready, 1 otherwise.
REM   Steps: install (winget) if missing -> start engine if
REM   stopped -> wait until "docker info" succeeds.
REM ============================================================
:ensure_docker
REM --- 1) Installed? If not, install Docker Desktop via winget. ---
where docker >nul 2>&1
if not errorlevel 1 goto :docker_check_engine
echo [Sanity] Docker not found - attempting automatic install...
where winget >nul 2>&1
if errorlevel 1 (
  echo [ERROR] winget is not available on this machine.
  echo Install Docker Desktop manually: https://www.docker.com/products/docker-desktop/
  exit /b 1
)
echo [Sanity] Installing Docker Desktop via winget (this can take several minutes)...
winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
  echo [ERROR] Docker Desktop install failed. Install it manually:
  echo    https://www.docker.com/products/docker-desktop/
  exit /b 1
)
REM Make docker reachable in THIS session without a relaunch.
set "PATH=%PATH%;%ProgramFiles%\Docker\Docker\resources\bin"
where docker >nul 2>&1
if errorlevel 1 (
  echo [Sanity] Docker installed. A sign-out/restart may be required for first use.
  echo          Re-run this script after Docker Desktop has finished setting up.
  exit /b 1
)

:docker_check_engine
REM --- 2) Engine running? "docker info" succeeds only when the daemon is up. ---
docker info >nul 2>&1
if not errorlevel 1 goto :docker_ready
echo [Sanity] Docker engine not running - starting Docker Desktop...
if exist "%ProgramFiles%\Docker\Docker\Docker Desktop.exe" (
  start "" "%ProgramFiles%\Docker\Docker\Docker Desktop.exe"
) else (
  start "" "Docker Desktop.exe" >nul 2>&1
)
echo [Sanity] Waiting for the Docker engine to become ready (up to ~150s)...
for /l %%n in (1,1,75) do (
  docker info >nul 2>&1
  if not errorlevel 1 goto :docker_ready
  powershell -NoProfile -Command "Start-Sleep -Seconds 2" >nul 2>&1
)
echo [ERROR] Docker engine did not become ready in time.
echo         Open Docker Desktop manually, wait until it says "Engine running", then re-run.
exit /b 1

:docker_ready
REM --- 3) Container mode: our images are Linux; bail out of Windows-containers mode. ---
set "DOCKER_OS="
for /f "usebackq delims=" %%i in (`docker info --format "{{.OSType}}" 2^>nul`) do set "DOCKER_OS=%%i"
if /i "%DOCKER_OS%"=="linux" goto :docker_backend_ok
echo [Sanity] Docker is in Windows-containers mode - switching to Linux containers...
if exist "%ProgramFiles%\Docker\Docker\DockerCli.exe" (
  "%ProgramFiles%\Docker\Docker\DockerCli.exe" -SwitchLinuxEngine
  powershell -NoProfile -Command "Start-Sleep -Seconds 5" >nul 2>&1
)
set "DOCKER_OS="
for /f "usebackq delims=" %%i in (`docker info --format "{{.OSType}}" 2^>nul`) do set "DOCKER_OS=%%i"
if /i "%DOCKER_OS%"=="linux" goto :docker_backend_ok
echo [WARN] Docker is still in Windows-containers mode - the Linux images
echo        (SearXNG, transcriber) cannot run. Switch from the Docker tray icon:
echo        right-click Docker -^> "Switch to Linux containers...".
:docker_backend_ok

REM --- 4) Backend: WSL2 is recommended; Hyper-V also works (informational only). ---
wsl -l -v >nul 2>&1
if errorlevel 1 (
  echo [Sanity] WSL not detected - Docker is likely on the Hyper-V backend.
  echo          That works, but WSL2 is recommended. Enable it in Docker Desktop:
  echo          Settings -^> General -^> "Use the WSL 2 based engine".
) else (
  echo [Sanity] WSL2 backend available.
)

echo [Sanity] Docker is installed and the engine is running.
exit /b 0
