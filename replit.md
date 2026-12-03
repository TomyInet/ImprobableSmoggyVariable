# Attendance System

A QR code-based student attendance tracker using Node.js, MongoDB Atlas, and Google Sheets.

## Features
- QR code scanner via webcam to record student attendance
- QR code generator to register new students and print ID cards
- Syncs attendance marks to Google Sheets (Present `/`, Late `L`, Absent `X`, Excused `E`)
- Logs all scans to MongoDB and a "SCAN LOGS" sheet
- Discord webhook notifications on each scan
- JWT-based admin login

## Tech Stack
- **Backend**: Node.js + Express
- **Database**: MongoDB Atlas (Mongoose)
- **Sheets**: Google Sheets API v4 (service account)
- **Auth**: JSON Web Tokens (JWT)

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `MONGODB_URI` | ✅ | MongoDB Atlas connection string |
| `DB_NAME` | optional | Database name (default: `attendance_system`) |
| `JWT_SECRET` | optional | JWT signing secret |
| `ADMIN_USERS` | optional | Comma-separated admin last names (default: `cruz,lorzano,comia`) |
| `PORT` | optional | HTTP port (default: `8080`) |
| `DATABASE_URL` | required on Replit Autoscale | Replit PostgreSQL connection string used to elect one Telegram long-polling instance (`Database_URL` is also accepted). |
| `TELEGRAM_BOT_TOKEN` | optional | Telegram BotFather token. Required for Telegram polling and notifications. |
| `TELEGRAM_CHAT_ID` | optional | Default Telegram notification chat ID. |
| `DISCORD_BOT_TOKEN` | optional | Discord bot token. Required for Discord bot notifications and commands. |
| `DISCORD_CHANNEL_ID` | optional | Discord text-channel ID for bot notifications. |
| `DISCORD_GUILD_NAME` | optional | Target server name when `DISCORD_CHANNEL_ID` is not set. |

Set these values in Replit Secrets for both the development app and the published deployment. The Settings > Discord Bot and Settings > Telegram Bot panels can check/reconnect the integrations; never paste bot tokens into organization settings or chat.

## Files
- `index.js` — Main Express server + all API routes
- `public/index.html` — Frontend (QR scanner + generator)
- `credentials.json` — Google Service Account key (keep private)
- `ecosystem.config.js` — PM2 config for production
- `setup.bat` — Windows VPS one-click setup script

## Windows VPS Deployment

See `setup.bat` for automated setup, or follow these steps manually:

1. Install [Node.js LTS](https://nodejs.org/)
2. Clone/copy this project folder to the VPS
3. Copy `.env.example` to `.env` and fill in values
4. Place your Google Service Account `credentials.json` in the root
5. Run `npm install --omit=dev`
6. Install PM2: `npm install -g pm2`
7. Start: `pm2 start ecosystem.config.js`
8. Auto-start on reboot: `pm2 save && pm2 startup`

## Google Sheets Setup

The service account (`credentials.json`) must be **shared as an Editor** on the target spreadsheet:
- Spreadsheet ID: `1nAHAZDbqU6dXj7-qCjNWsy4yfKBgRRqJM5bfJwmI0Mw`
- Go to the sheet → Share → add the service account email as Editor

## Admin Login
Log in using your last name (must be in `ADMIN_USERS` list). Default allowed names: `cruz`, `lorzano`, `comia`.

## User Preferences
