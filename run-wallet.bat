@echo off
setlocal
cd /d "%~dp0"
title Digital Wallet setup

rem ---------------------------------------------------------------
rem  One-click setup for Windows with a local PostgreSQL install.
rem  Creates the databases, runs migrations and tests, then starts
rem  the server, opens the UI and runs the concurrency demo.
rem ---------------------------------------------------------------

set "PSQL="
for %%v in (18 17 16 15) do (
  if not defined PSQL if exist "C:\Program Files\PostgreSQL\%%v\bin\psql.exe" set "PSQL=C:\Program Files\PostgreSQL\%%v\bin\psql.exe"
)
if not defined PSQL (
  echo Could not find psql.exe under C:\Program Files\PostgreSQL\
  pause
  exit /b 1
)
echo Using %PSQL%
echo.

rem Read the password without showing it on screen.
for /f "usebackq delims=" %%p in (`powershell -NoProfile -Command "$s = Read-Host 'PostgreSQL password for user postgres' -AsSecureString; [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))"`) do set "PGPASSWORD=%%p"

rem Both psql and the app read the password from PGPASSWORD, so it never goes into a URL.
set "DATABASE_URL=postgres://postgres@localhost:5432/wallet"
set "TEST_DATABASE_URL=postgres://postgres@localhost:5432/wallet_test"

echo.
echo [1/5] Checking the password...
"%PSQL%" -h localhost -U postgres -d postgres -c "SELECT 1" >nul 2>&1
if errorlevel 1 (
  echo Could not connect. The password is probably wrong. Run this file again.
  pause
  exit /b 1
)
echo       OK

echo [2/5] Creating databases wallet and wallet_test (skipped if they exist)...
"%PSQL%" -h localhost -U postgres -d postgres -c "CREATE DATABASE wallet" >nul 2>&1
"%PSQL%" -h localhost -U postgres -d postgres -c "CREATE DATABASE wallet_test" >nul 2>&1
echo       OK

echo [3/5] Installing packages and running migrations...
if not exist node_modules call npm install
call npm run migrate
if errorlevel 1 ( echo Migration failed. & pause & exit /b 1 )

echo [4/5] Running tests...
call npm test
if errorlevel 1 ( echo Some tests failed. Scroll up to see which. & pause & exit /b 1 )

echo.
echo [5/5] Starting the server. The UI opens in your browser and the
echo       concurrency demo runs in a second window.
echo       Press Ctrl+C here to stop the server.
echo.
start "" cmd /c "timeout /t 3 >nul & start http://localhost:3000"
start "Concurrency demo" cmd /k "timeout /t 4 >nul & npm run demo:concurrency"
call npm start
