# Estrada Attendance System

A QR code-based student attendance tracker (Node.js + Express) imported from a zip upload. The actual app lives in the nested folder `Estrada-attendance/Estrada-attendance/` (this nesting came from the original zip and was left as-is).

## Tech Stack
- **Backend**: Node.js + Express
- **Database**: MongoDB Atlas (Mongoose) — currently disabled, see below
- **Sheets**: Google Sheets API v4 (service account, `credentials.json`)
- **Auth**: JSON Web Tokens (JWT)
- **Frontend**: static HTML/JS served from `public/`

## Running on Replit
- Workflow **"Start application"** runs `cd Estrada-attendance/Estrada-attendance && node index.js` and serves on port 5000 (webview).
- Node.js 20 was installed as the project's language module.
- Config lives in `Estrada-attendance/Estrada-attendance/.env` (kept as the project's original convention, not Replit Secrets, since it was imported this way).
- `PORT=5000` was added to that `.env` so the app binds to the port Replit's webview expects.

## Database
`MONGODB_URI` is stored as a Replit Secret (not in `.env`) and connects to the user's MongoDB Atlas cluster. All features, including MongoDB-backed scan logs and admin data, are active.

## User Preferences
None recorded yet.
