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
| `SESSION_SECRET` or `JWT_SECRET` | ✅ | Stable session signing secret (Render supports either name) |
| `ADMIN_USERNAME` | for bootstrap login | Initial administrator username; configure with `ADMIN_PASSWORD` |
| `ADMIN_PASSWORD` | for bootstrap login | Initial administrator password; store as a Render secret |
| `GOOGLE_CREDENTIALS_JSON` | optional | Google service-account JSON for Render-hosted Sheets integration |
| `PORT` | optional | HTTP port provided by Render (local default: `5000`) |
| `DATABASE_URL` | optional | Legacy PostgreSQL connection used to elect one Telegram long-polling instance (`Database_URL` is also accepted). |
| `TELEGRAM_BOT_TOKEN` | optional | Telegram BotFather token. Required for Telegram polling and notifications. |
| `TELEGRAM_CHAT_ID` | optional | Default Telegram notification chat ID. |
| `DISCORD_BOT_TOKEN` | optional | Discord bot token. Required for Discord bot notifications and commands. |
| `DISCORD_CHANNEL_ID` | optional | Discord text-channel ID for bot notifications. |
| `DISCORD_GUILD_NAME` | optional | Target server name when `DISCORD_CHANNEL_ID` is not set. |

Set deployment values in the Render Environment settings. Use `TELEGRAM_BOT_TOKEN` (or `TELEGRAM_TOKEN`) and `DISCORD_BOT_TOKEN` (or `DISCORD_TOKEN`) for bot tokens. Render uses the MongoDB connection for the Telegram poller singleton lease; it does not require the legacy Replit `DATABASE_URL`. The Settings > Discord Bot and Settings > Telegram Bot panels can check/reconnect the integrations; never paste bot tokens into organization settings or chat.

## Files
- `index.js` — Main Express server + all API routes
- `public/index.html` — Frontend (QR scanner + generator)
- `credentials.json` — optional local Google Service Account key (keep private; use `GOOGLE_CREDENTIALS_JSON` on Render)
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
Configure a unique `ADMIN_USERNAME` and strong `ADMIN_PASSWORD` in Render's environment to bootstrap the owner account. Additional administrators are managed in the protected Admin interface. There are no default or hardcoded administrator passwords.

## User Preferences
