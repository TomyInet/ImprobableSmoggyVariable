@echo off
echo ============================================
echo  Attendance System - Windows VPS Setup
echo ============================================

echo.
echo [1/4] Checking Node.js...
node --version >nul 2>&1
IF %ERRORLEVEL% NEQ 0 (
    echo ERROR: Node.js is not installed.
    echo Download from https://nodejs.org/ (LTS version recommended)
    pause
    exit /b 1
)
node --version
echo Node.js found.

echo.
echo [2/4] Installing dependencies...
call npm install --omit=dev
IF %ERRORLEVEL% NEQ 0 (
    echo ERROR: npm install failed.
    pause
    exit /b 1
)

echo.
echo [3/4] Installing PM2 globally...
call npm install -g pm2
IF %ERRORLEVEL% NEQ 0 (
    echo WARNING: PM2 install failed. You can still run with: node index.js
)

echo.
echo [4/4] Checking required files...
IF NOT EXIST ".env" (
    echo WARNING: .env file not found. Copying from .env.example...
    copy .env.example .env
    echo IMPORTANT: Edit .env and fill in your MONGODB_URI and other values before starting.
) ELSE (
    echo .env found.
)

IF NOT EXIST "credentials.json" (
    echo ERROR: credentials.json not found. Place your Google Service Account JSON key file here.
    pause
    exit /b 1
) ELSE (
    echo credentials.json found.
)

echo.
echo ============================================
echo  Setup complete!
echo.
echo  To start the server:
echo    pm2 start ecosystem.config.js
echo    pm2 save
echo    pm2 startup
echo.
echo  Or without PM2:
echo    node index.js
echo.
echo  The app will run on http://localhost:8080
echo ============================================
pause
