@echo off
setlocal
cd /d "%~dp0"
title Digital Wallet (Docker database)

rem ---------------------------------------------------------------
rem  One-click setup using Docker only for PostgreSQL.
rem  Runs a postgres:16 container on port 5433 (user/password: wallet),
rem  so it does not clash with a PostgreSQL already installed on 5432.
rem ---------------------------------------------------------------

echo [1/6] Checking Docker...
docker info >nul 2>&1
if errorlevel 1 (
  echo Docker Desktop is not running. Open it, wait until it says "Engine running", then run this file again.
  pause
  exit /b 1
)
echo       OK

echo [2/6] Starting the database container (first time downloads the image)...
docker start wallet-db >nul 2>&1
if errorlevel 1 (
  docker run -d --name wallet-db -e POSTGRES_USER=wallet -e POSTGRES_PASSWORD=wallet -e POSTGRES_DB=wallet -p 5433:5432 postgres:16-alpine
  if errorlevel 1 ( echo Could not start the database container. & pause & exit /b 1 )
)

echo       Waiting for the database to be ready...
set /a tries=0
:wait
docker exec wallet-db pg_isready -h 127.0.0.1 -U wallet -d wallet >nul 2>&1
if not errorlevel 1 goto ready
set /a tries+=1
if %tries% geq 60 ( echo The database did not start in time. & pause & exit /b 1 )
timeout /t 1 >nul
goto wait
:ready
echo       OK

echo [3/6] Creating the test database (skipped if it exists)...
docker exec wallet-db psql -U wallet -d wallet -c "CREATE DATABASE wallet_test" >nul 2>&1
echo       OK

set "DATABASE_URL=postgres://wallet:wallet@localhost:5433/wallet"
set "TEST_DATABASE_URL=postgres://wallet:wallet@localhost:5433/wallet_test"

echo [4/6] Installing packages and running migrations...
if not exist node_modules call npm install
call npm run migrate
if errorlevel 1 ( echo Migration failed. & pause & exit /b 1 )

echo [5/6] Running tests...
call npm test
if errorlevel 1 ( echo Some tests failed. Scroll up to see which. & pause & exit /b 1 )

echo.
echo [6/6] Starting the server. The UI opens in your browser and the
echo       concurrency demo runs in a second window.
echo       Press Ctrl+C here to stop the server.
echo.
start "" cmd /c "timeout /t 3 >nul & start http://localhost:3000"
start "Concurrency demo" cmd /k "timeout /t 4 >nul & npm run demo:concurrency"
call npm start
