const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { google } = require('googleapis');
const mongoose = require('mongoose');
const { Pool } = require('pg');
const fetchModule = require('node-fetch');
const fetch = typeof fetchModule === 'function' ? fetchModule : fetchModule.default;
const dotenv = require('dotenv');
const multer = require('multer');
const FormData = require('form-data');
const { distance: levenshteinDistance } = require('fastest-levenshtein');
const { Client, GatewayIntentBits, AttachmentBuilder, EmbedBuilder } = require('discord.js');
const {
    loadModels: loadInsightFaceModels,
    detectFaces,
    detectFacesWithOrientation,
    extractEmbedding,
    matchEmbedding,
    isFrontalFace,
    cosineSimilarity,
    FACE_MATCH_THRESHOLD_SERVER,
    FACE_MATCH_MARGIN_SERVER,
} = require('./face_engine');
let insightFaceReadyPromise = null;
function ensureInsightFaceModels() {
    if (!insightFaceReadyPromise) {
        insightFaceReadyPromise = loadInsightFaceModels()
            .then(() => true)
            .catch((err) => {
                console.error('InsightFace model load failed; QR scanning remains available:', err.message);
                return false;
            });
    }
    return insightFaceReadyPromise;
}

dotenv.config({ path: path.join(__dirname, '.env'), override: false });

function firstConfiguredEnv(...names) {
    for (const name of names) {
        const value = process.env[name];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
}

console.log('STARTUP:', 'cwd', process.cwd(), '__dirname', __dirname, 'MONGODB_URI set?', !!process.env.MONGODB_URI);

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(cors());
const PUBLIC_DIR = path.join(__dirname, 'public');
const PUBLIC_APP_FILE = path.join(PUBLIC_DIR, 'index.html');
app.use(express.static(PUBLIC_DIR, { index: false }));
app.get(['/', '/scanner'], (req, res) => res.sendFile(PUBLIC_APP_FILE));
app.get('/admin', (req, res) => res.sendFile(PUBLIC_APP_FILE));
app.get('/index.html', (req, res) => res.redirect(302, '/admin'));
const SERVER_INSTANCE_ID = crypto.randomUUID();
const APP_RESTART_EXIT_CODE = 75;
let appRestartRequested = false;

const MONGODB_URI = firstConfiguredEnv('MONGODB_URI', 'MONGO_URI');
const REPLIT_DATABASE_URL = process.env.DATABASE_URL
    || process.env.Database_URL
    || process.env.REPLIT_DATABASE_URL
    || process.env.REPLIT_DB_URL;
const DB_NAME = process.env.DB_NAME || 'attendance_system';
const configuredJwtSecret = firstConfiguredEnv('SESSION_SECRET', 'JWT_SECRET');
const JWT_SECRET = configuredJwtSecret || crypto.randomBytes(64).toString('hex');
const JWT_ALGORITHM = 'HS256';
if (!configuredJwtSecret) {
    console.warn('SESSION_SECRET/JWT_SECRET is not configured; sessions will be invalidated after each restart. Set a stable session secret in Render.');
}
const DB_ENABLED = !!MONGODB_URI && !MONGODB_URI.includes('YOUR_PASSWORD') && !MONGODB_URI.includes('YOUR_NEW_SECURE_PASSWORD');
const IS_RENDER = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID);
const TELEGRAM_LOCK_USE_POSTGRES = Boolean(REPLIT_DATABASE_URL) && !IS_RENDER;
let dbReady = false;
let replitDbPool = null;
let replitDbReady = false;
let replitDbLastError = '';
let replitDbConnectPromise = null;
let replitDbRetryTimer = null;
let telegramPollerLockClient = null;
let telegramMongoPollerLockHeld = false;
let telegramMongoPollerLockRenewTimer = null;
const TELEGRAM_MONGO_LOCK_ID = 'telegram-bot-poller';
const TELEGRAM_MONGO_LOCK_LEASE_MS = 90000;

if (!DB_ENABLED) {
    console.warn('⚠️ MongoDB is disabled because MONGODB_URI is missing or contains a placeholder.');
    console.warn('   The server will still start in limited mode, but database-backed features will be unavailable.');
}

app.get('/health', (req, res) => {
    return res.json({
        status: dbReady ? 'ok' : 'degraded',
        instanceId: SERVER_INSTANCE_ID,
        port: process.env.PORT || 5000,
        dbUriSet: !!MONGODB_URI,
        dbConnected: dbReady,
        telegramPolling: telegramPolling,
        telegramPollerLockBackend: telegramPollerLockBackend(),
        telegramPollerLockHeld: isTelegramPollerLockHeld(),
        replitDbConnected: replitDbReady,
        replitDbUriSet: !!REPLIT_DATABASE_URL,
        cwd: process.cwd(),
        dirname: __dirname,
    });
});
const BOOTSTRAP_ADMIN_USERNAME = String(process.env.ADMIN_USERNAME || '').trim().toLowerCase();
const BOOTSTRAP_ADMIN_PASSWORD_HASH = BOOTSTRAP_ADMIN_USERNAME && process.env.ADMIN_PASSWORD
    ? crypto.scryptSync(process.env.ADMIN_PASSWORD, BOOTSTRAP_ADMIN_USERNAME, 64)
    : null;

const PRIMARY_SPREADSHEET_ID = process.env.SPREADSHEET_ID || '1nAHAZDbqU6dXj7-qCjNWsy4yfKBgRRqJM5bfJwmI0Mw';
const CREDENTIALS_FILE = path.join(__dirname, 'credentials.json');
const SHEETS = [
    { name: 'Attendance boys', gid: '1508453331' },
    { name: 'Attendance girls', gid: '1571274624' },
];
const TEST_SPREADSHEET_ID = (process.env.TEST_SPREADSHEET_ID || '').trim();
const TEST_SHEETS = (process.env.TEST_SHEETS || 'Attendance boys,Attendance girls')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => ({ name }));

function getSpreadsheetIdForAdmin() {
    return PRIMARY_SPREADSHEET_ID;
}
const STATIC_SPREADSHEET_TARGETS = [
    { spreadsheetId: PRIMARY_SPREADSHEET_ID, sheets: SHEETS, orgName: '11 - Estrada (Prod)' },
    ...(TEST_SPREADSHEET_ID ? [{ spreadsheetId: TEST_SPREADSHEET_ID, sheets: TEST_SHEETS, orgName: '11 - Estrada (test)' }] : []),
];

// Organizations created dynamically via the multi-org dashboard. Kept in memory
// (mirrored from MongoDB) and merged with the static legacy targets above so
// every existing Sheets-reading/writing function keeps working unmodified.
let DYNAMIC_ORG_TARGETS = [];
function getSpreadsheetTargets() {
    return DYNAMIC_ORG_TARGETS.length ? STATIC_SPREADSHEET_TARGETS.concat(DYNAMIC_ORG_TARGETS) : STATIC_SPREADSHEET_TARGETS;
}
function orgToTarget(org) {
    const sheets = [];
    if (org.boysSheet) sheets.push({ name: org.boysSheet, gender: 'boys' });
    if (org.girlsSheet) sheets.push({ name: org.girlsSheet, gender: 'girls' });
    return {
        spreadsheetId: org.spreadsheetId,
        sheets,
        orgId: String(org._id),
        orgName: org.name,
    };
}
// Full list of every organization (built-in + user-created), used for the
// org switcher UI and resolving `X-Org-Id` headers.
let ALL_ORG_META = [];
function isExcludedOrganization(organization) {
    return String(organization.name || '').toLowerCase().replace(/[^a-z]/g, '').startsWith('eagleseye');
}

async function refreshDynamicOrgTargets() {
    if (!DB_ENABLED || !OrganizationModel) return;
    try {
        const orgs = await OrganizationModel.find({}).lean();
        const availableOrgs = orgs.filter((organization) => !isExcludedOrganization(organization));
        // Built-in orgs (Production/Test) are already covered by STATIC_SPREADSHEET_TARGETS;
        // only user-created orgs need to be merged in dynamically for Sheets I/O.
        DYNAMIC_ORG_TARGETS = availableOrgs.filter((o) => !o.builtIn && o.spreadsheetId && (o.boysSheet || o.girlsSheet)).map(orgToTarget);
        ALL_ORG_META = availableOrgs.map((o) => ({
            orgId: String(o._id),
            name: o.name,
            spreadsheetId: o.spreadsheetId,
            boysSheet: o.boysSheet || null,
            girlsSheet: o.girlsSheet || null,
            builtIn: !!o.builtIn,
        }));
    } catch (err) {
        console.error('Failed to refresh organization targets:', err.message);
    }
}

// Resolves which organization a request should act against: an explicit
// `X-Org-Id` header wins, otherwise fall back to the legacy spreadsheet bound
// to the admin's password at login time.
function getActiveOrgContext(req) {
    const headerOrgId = (req.headers['x-org-id'] || '').trim();
    if (headerOrgId) {
        const org = ALL_ORG_META.find((o) => o.orgId === headerOrgId || o.spreadsheetId === headerOrgId);
        if (org) {
            return { spreadsheetId: org.spreadsheetId, orgName: org.name, orgId: org.orgId, environment: activeEnvironment(req) };
        }
    }
    const legacySpreadsheetId = req.admin && req.admin.spreadsheetId ? req.admin.spreadsheetId : null;
    const legacyOrg = legacySpreadsheetId ? ALL_ORG_META.find((o) => o.spreadsheetId === legacySpreadsheetId) : null;
    return {
        spreadsheetId: legacySpreadsheetId,
        orgName: legacyOrg ? legacyOrg.name : null,
        orgId: legacyOrg ? legacyOrg.orgId : null,
        environment: activeEnvironment(req),
    };
}

function isCheckoutEnabledForOrg(orgCtx) {
    return /eagles\s+eye/i.test(String(orgCtx?.orgName || ''));
}

function getAvailableSheetNames() {
    return Array.from(new Set(getSpreadsheetTargets().flatMap((target) => target.sheets.map((sheet) => sheet.name))));
}
function getTargetForSheet(sheetName, adminSpreadsheetId = null) {
    if (adminSpreadsheetId) {
        return getSpreadsheetTargets().find((target) => target.spreadsheetId === adminSpreadsheetId && target.sheets.some((sheet) => sheet.name === sheetName))
            || getSpreadsheetTargets().find((target) => target.sheets.some((sheet) => sheet.name === sheetName)) || getSpreadsheetTargets()[0];
    }
    return getSpreadsheetTargets().find((target) => target.sheets.some((sheet) => sheet.name === sheetName)) || getSpreadsheetTargets()[0];
}
function getTargetForSpreadsheet(spreadsheetId) {
    return getSpreadsheetTargets().find((target) => target.spreadsheetId === spreadsheetId) || getSpreadsheetTargets()[0];
}
function getAdminSpreadsheetTargets(adminSpreadsheetId) {
    if (!adminSpreadsheetId || adminSpreadsheetId === PRIMARY_SPREADSHEET_ID) {
        return [{ spreadsheetId: PRIMARY_SPREADSHEET_ID, sheets: SHEETS }];
    }
    if (adminSpreadsheetId === TEST_SPREADSHEET_ID && TEST_SPREADSHEET_ID) {
        return [{ spreadsheetId: TEST_SPREADSHEET_ID, sheets: TEST_SHEETS }];
    }
    return getSpreadsheetTargets();
}
const SCAN_LOG_SHEET = 'SCAN LOGS';
const ATTENDANCE_START_COLUMN = 3; // C
const ATTENDANCE_END_COLUMN = 33; // AG (31 days, C through AG)
const ROW_START = 9;

function createNoopCollection() {
    const cursor = {
        sort: () => cursor,
        limit: () => cursor,
        toArray: async () => [],
    };
    return {
        createIndex: async () => {},
        dropIndex: async () => {},
        updateOne: async () => ({}),
        insertOne: async () => ({}),
        countDocuments: async () => 0,
        findOne: async () => null,
        deleteMany: async () => ({}),
        updateMany: async () => ({}),
        find: () => cursor,
    };
}

// --- Performance caches ---
let rosterCache = {}; // keyed by spreadsheetId or 'ALL' -> { data: Map, loadedAt }
const ROSTER_TTL_MS = 5 * 60 * 1000; // 5 min
const dateColCache = new Map(); // key: 'SheetName:date' -> column index
const ROW_END = 38;
const DATE_HEADER_ROW = 6;
const ALLOWED_MARKS = ['/', 'L', 'X', 'E'];
const REMOVE_STATUS_MARK = 'REMOVE';

let db;
let rosterCollection = createNoopCollection();
let scanLogCollection = createNoopCollection();
let attendanceCollection = createNoopCollection();
let overrideLogCollection = createNoopCollection();
let classDeliveryCollection = createNoopCollection();
let overrideApprovalCollection = createNoopCollection();
let notificationFailureCollection = createNoopCollection();
let faceRecognitionLogCollection = createNoopCollection();
let telegramOrgSelectionCollection = createNoopCollection();
let telegramDiscoveredGroupCollection = createNoopCollection();
let telegramConnectChallengeCollection = createNoopCollection();
let telegramPollerLockCollection = createNoopCollection();
const faceRecognitionTokens = new Map();
const dailySummaryTimers = new Map();
let lastAbsenceCutoffRun = '';

if (!DB_ENABLED) {
    rosterCollection = scanLogCollection = attendanceCollection = overrideLogCollection = classDeliveryCollection = overrideApprovalCollection = notificationFailureCollection = faceRecognitionLogCollection = telegramDiscoveredGroupCollection = telegramConnectChallengeCollection = createNoopCollection();
}

// ─── ORGANIZATIONS (multi-tenant isolation) ─────────────────────────────────
// Each organization owns its own spreadsheet, roster, attendance data, Discord
// bot routing, and (future) facial-recognition profiles. Data is isolated by
// scoping every Mongo query with `orgId` and by keeping each org's Sheets
// reads/writes pointed only at that org's spreadsheetId (see getSpreadsheetTargets()).
const organizationSchema = new mongoose.Schema({
    name: { type: String, required: true },
    spreadsheetId: { type: String, required: true },
    environment: { type: String, enum: ['production', 'test', 'development'], default: 'production', index: true },
    environmentConfigs: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    boysSheet: { type: String, default: null },
    girlsSheet: { type: String, default: null },
    discordWebhookUrl: { type: String, default: null },
    builtIn: { type: Boolean, default: false },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
});
let OrganizationModel = null;

const ENVIRONMENTS = ['production', 'test', 'development'];
const PERMISSIONS = [
    'production_access', 'test_access', 'development_access',
    'view_attendance', 'modify_attendance', 'add_students', 'modify_students',
    'remove_students', 'manage_qr', 'manage_facial_recognition', 'view_reports',
    'export_reports', 'modify_settings', 'manage_discord', 'manage_telegram',
    'manage_webhook', 'manage_google_sheets', 'manage_organisations',
    'manage_administrators', 'view_logs', 'clear_logs', 'manage_backups',
    'restore_backups',
];
const DEFAULT_SETTINGS = {
    general: { verboseLogging: false },
    organisation: { verboseLogging: false },
    attendance: {
        enabled: true, adminScannerEnabled: false, startTime: '04:00', endTime: '16:00', lateThreshold: 15,
        gracePeriod: 0, automaticLate: true, automaticAbsent: true,
        automaticAbsentTime: '07:31', automaticClosing: false,
        allowAfterClosing: false, administratorOverride: true, duplicateScanCooldown: 10,
        allowDuplicateScans: false, manualModification: true, attendanceReset: false,
        historicalModification: false, weekendAttendance: false, holidayAttendance: false,
        notificationTiming: 'immediate', verboseLogging: false,
    },
    qr: { verboseLogging: false },
    facialRecognition: { verboseLogging: false },
    discordBot: { enabled: false, token: '', guildId: '', channelIds: [], adminRoleIds: [], commandPermissions: {}, notificationSettings: {}, messageFormat: '', botStatus: '', connectionSettings: {}, verboseLogging: false },
    telegramBot: { enabled: false, token: '', chatId: '', adminUserIds: [], adminGroupId: '', commandPermissions: {}, notificationSettings: {}, messageFormat: '', connectionSettings: {}, verboseLogging: false },
    discordWebhook: { enabled: false, url: '', notificationTypes: {}, retryCount: 3, retryDelay: 1000, verboseLogging: false },
    notifications: { discord: true, telegram: true, webhookFallback: true, attendance: true, late: true, absent: true, excused: true, dailySummaries: false, automaticReports: false, errorNotifications: true, systemAlerts: true, retryCount: 3, retryDelay: 1000, verboseLogging: false },
    googleSheets: { verboseLogging: false },
    students: { verboseLogging: false },
    administratorsPermissions: { verboseLogging: false },
    commands: { verboseLogging: false },
    reports: { verboseLogging: false },
    logs: { globalVerboseLogging: false, level: 'info', retentionDays: 90, verboseLogging: false },
    security: { productionLock: true, requireConfirmationForProductionModifications: true, verboseLogging: false },
    section36: {
        qrCheckInOut: true,
        trainingPeriodRestrictions: true,
        telegramOverrideRequests: true,
        overrideAuthorisation: true,
        discordOverrideIntegration: true,
        crossPlatformOverrideSync: true,
    },
    backups: { verboseLogging: false },
    advanced: { verboseLogging: false },
};

function deepCloneSettings(data) {
    if (data === undefined) return undefined;
    return JSON.parse(JSON.stringify(data));
}

function createDefaultSettingsDocument() {
    return {
        production: deepCloneSettings(DEFAULT_SETTINGS),
        test: deepCloneSettings(DEFAULT_SETTINGS),
        development: deepCloneSettings(DEFAULT_SETTINGS),
    };
}

function deepMergeSettings(base, incoming) {
    const source = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        return source;
    }
    for (const [key, value] of Object.entries(incoming)) {
        // Preserve the default for malformed values from older settings
        // documents. In particular, an old false boolean could have been
        // serialized as {}, which must not become truthy at runtime.
        if (Object.prototype.hasOwnProperty.call(source, key) && typeof source[key] === 'boolean') {
            if (typeof value === 'boolean') source[key] = value;
            continue;
        }
        if (value && typeof value === 'object' && !Array.isArray(value) && source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
            source[key] = deepMergeSettings(source[key], value);
        } else {
            source[key] = deepCloneSettings(value);
        }
    }
    return source;
}

async function getOrganizationSettings(orgId, environment = 'production') {
    const defaults = createDefaultSettingsDocument()[environment] || deepCloneSettings(DEFAULT_SETTINGS);
    if (!orgId || !SettingsModel) return defaults;
    const stored = await SettingsModel.findOne({ orgId }).lean();
    const storedSettings = stored?.environments?.[environment];
    const settings = storedSettings ? deepMergeSettings(defaults, storedSettings) : defaults;
    // The old 07:00–17:00 pair was the shipped default, not a custom scanner schedule.
    // Move only that untouched legacy default to the new 04:00–16:00 baseline.
    if (storedSettings?.attendance?.startTime === '07:00'
        && storedSettings?.attendance?.endTime === '17:00') {
        settings.attendance.startTime = DEFAULT_SETTINGS.attendance.startTime;
        settings.attendance.endTime = DEFAULT_SETTINGS.attendance.endTime;
    }
    return settings;
}

function getDefaultSection36Settings() {
    return {
        qrCheckInOut: true,
        trainingPeriodRestrictions: true,
        telegramOverrideRequests: true,
        overrideAuthorisation: true,
        discordOverrideIntegration: true,
        crossPlatformOverrideSync: true,
    };
}

async function getSection36Settings(orgId = null, environment = 'production') {
    const settings = await getOrganizationSettings(orgId, environment);
    return {
        ...getDefaultSection36Settings(),
        ...(settings?.section36 || {}),
    };
}

function getSection36FeatureStatus(settings, featureKey, fallbackValue = true) {
    if (!settings || typeof settings !== 'object') return fallbackValue;
    if (typeof settings[featureKey] === 'boolean') return settings[featureKey];
    return fallbackValue;
}

function timeOfDayToMinutes(value) {
    if (typeof value !== 'string') return null;
    const match = value.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    return match ? (Number(match[1]) * 60) + Number(match[2]) : null;
}

function formatTimeLabel(value) {
    const minutes = timeOfDayToMinutes(value);
    if (minutes === null) return String(value || '');
    const hour = Math.floor(minutes / 60);
    return `${(hour % 12) || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

function isValidScanTimeWindow(startTime, endTime) {
    const startMinutes = timeOfDayToMinutes(startTime);
    const endMinutes = timeOfDayToMinutes(endTime);
    return startMinutes !== null && endMinutes !== null && startMinutes < endMinutes;
}

function isWithinTrainingWindow(
    date = new Date(),
    startTime = DEFAULT_SETTINGS.attendance.startTime,
    endTime = DEFAULT_SETTINGS.attendance.endTime,
) {
    if (!isValidScanTimeWindow(startTime, endTime)) return false;
    const c = getManilaComponents(date);
    const minutes = (c.hour * 60) + c.minute;
    return minutes >= timeOfDayToMinutes(startTime) && minutes < timeOfDayToMinutes(endTime);
}
const adminSchema = new mongoose.Schema({
    name: { type: String, required: true },
    username: { type: String, required: true, unique: true, index: true },
    passwordHash: { type: String, required: true },
    role: { type: String, default: 'Staff/Admin' },
    organisationIds: { type: [String], default: [] },
    environmentAccess: { type: [String], enum: ENVIRONMENTS, default: [] },
    permissions: { type: [String], default: [] },
    allowedCommands: { type: [String], default: [] },
    allowedSheets: { type: [String], default: [] },
    attendancePermissions: { type: [String], default: [] },
    enabled: { type: Boolean, default: true },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
});
const settingsSchema = new mongoose.Schema({
    orgId: { type: String, required: true, unique: true, index: true },
    environments: { type: mongoose.Schema.Types.Mixed, default: () => createDefaultSettingsDocument() },
    updatedBy: { type: String, default: null },
    updatedAt: { type: Date, default: Date.now },
});
const activityLogSchema = new mongoose.Schema({
    orgId: { type: String, index: true },
    environment: { type: String, enum: ENVIRONMENTS, default: 'production', index: true },
    timestamp: { type: Date, default: Date.now, index: true },
    level: { type: String, enum: ['ERROR', 'WARN', 'INFO', 'DEBUG', 'VERBOSE'], default: 'INFO', index: true },
    administrator: String, category: String, action: String, command: String,
    target: String, previousValue: mongoose.Schema.Types.Mixed, newValue: mongoose.Schema.Types.Mixed,
    result: String, error: String, source: String, component: String,
});
let AdminModel = null;
let SettingsModel = null;
let ActivityLogModel = null;

// Facial Recognition profile: one enrolled embedding per student, isolated
// per-organization. Recognition always resolves to studentId — never a name.
const facialProfileSchema = new mongoose.Schema({
    orgId: { type: String, required: true, index: true },
    studentId: { type: String, required: true },
    studentName: { type: String, required: true },
    // Multiple 128-d embeddings per student (one per captured enrollment sample),
    // kept distinct rather than averaged — matching against every sample and
    // taking the best score is far more robust to lighting/angle/pose than a
    // single blended vector, and it's what makes look-alike/sibling rejection
    // possible (see FACE_MATCH_THRESHOLD / FACE_MATCH_MARGIN in the scanner).
    descriptors: { type: [[Number]], default: [] },
    images: { type: [String], default: [] }, // base64 data URIs of enrollment photos
    enrolledBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
});
facialProfileSchema.index({ orgId: 1, studentId: 1 }, { unique: true });
let FacialProfileModel = null;

// Student profile: school-ID verification image + face-enrollment metadata.
// Attendance history itself stays in `attendanceCollection` (studentId is the
// join key); this collection only holds the identity/enrollment record.
const studentProfileSchema = new mongoose.Schema({
    orgId: { type: String, required: true, index: true },
    studentId: { type: String, required: true }, // Student ID/LRN (roster name today)
    fullName: { type: String, required: true },
    section: { type: String, default: null },
    gender: { type: String, default: null },
    schoolIdImage: { type: String, default: null }, // base64 data URI, front of school ID
    enrollmentStatus: { type: String, enum: ['not_enrolled', 'enrolled'], default: 'not_enrolled' },
    dateEnrolled: { type: Date, default: null },
    lastUpdated: { type: Date, default: Date.now },
    updatedBy: { type: String, default: null },
});
studentProfileSchema.index({ orgId: 1, studentId: 1 }, { unique: true });
let StudentProfileModel = null;

function requireIdAdmin(req, res, next) {
    if (!hasPermission(req, 'manage_facial_recognition')) {
        return res.status(403).json({ status: 'error', message: 'Missing permission: manage_facial_recognition' });
    }
    return next();
}

function getGoogleCredentials() {
    const configuredCredentials = (process.env.GOOGLE_CREDENTIALS_JSON || '').trim();
    if (configuredCredentials) {
        try {
            return JSON.parse(configuredCredentials);
        } catch (err) {
            throw new Error('GOOGLE_CREDENTIALS_JSON must contain valid service-account JSON.');
        }
    }
    if (fs.existsSync(CREDENTIALS_FILE)) {
        return JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
    }
    return null;
}

const googleCredentials = getGoogleCredentials();
const googleCredentialsFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
if (!googleCredentials && !googleCredentialsFile) {
    console.warn('Google Sheets credentials are not configured. Set GOOGLE_CREDENTIALS_JSON in the Render environment.');
}
const auth = new google.auth.GoogleAuth({
    ...(googleCredentials
        ? { credentials: googleCredentials }
        : googleCredentialsFile
            ? { keyFile: googleCredentialsFile }
            : {}),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

const sheetsService = google.sheets({ version: 'v4', auth });

async function connectDb() {
    if (!DB_ENABLED) {
        console.warn('⚠️ Skipping MongoDB connection because DB is disabled.');
        dbReady = false;
        return;
    }

    await mongoose.connect(MONGODB_URI, { dbName: DB_NAME });

    db = mongoose.connection.db;
    rosterCollection = db.collection('Database');
    scanLogCollection = db.collection('Scan Logs');
    attendanceCollection = db.collection('Attendance');
    overrideLogCollection = db.collection('Override Logs');
    classDeliveryCollection = db.collection('Class Delivery');
    overrideApprovalCollection = db.collection('Attendance Override Requests');
    notificationFailureCollection = db.collection('Notification Failures');
    faceRecognitionLogCollection = db.collection('Face Recognition Logs');
    telegramOrgSelectionCollection = db.collection('Telegram Organization Selections');
    telegramDiscoveredGroupCollection = db.collection('Telegram Organization Groups');
    telegramConnectChallengeCollection = db.collection('Telegram Group Connect Challenges');
    telegramPollerLockCollection = db.collection('Telegram Poller Locks');

    // Attendance records are organization-scoped. Older records predate the
    // spreadsheetId field and belong to the primary spreadsheet.
    try {
        await attendanceCollection.dropIndex('studentId_1');
        await attendanceCollection.dropIndex('studentId_1_spreadsheetId_1');
    } catch (err) {
        if (!/not found|index not found/i.test(err.message || '')) {
            console.warn('Attendance legacy index cleanup skipped:', err.message);
        }
    }
    await attendanceCollection.updateMany(
        { spreadsheetId: { $exists: false } },
        { $set: { spreadsheetId: PRIMARY_SPREADSHEET_ID, environment: 'production' } },
    );
    await attendanceCollection.updateMany(
        { environment: { $exists: false } },
        { $set: { environment: 'production' } },
    );
    await Promise.all([
        attendanceCollection.createIndex({ studentId: 1, spreadsheetId: 1, environment: 1 }, { unique: true }),
        attendanceCollection.createIndex({ spreadsheetId: 1, 'attendanceHistory.date': 1 }),
        attendanceCollection.createIndex({ 'attendanceHistory.date': 1 }),
        scanLogCollection.createIndex({ studentId: 1, timestamp: 1 }),
        overrideLogCollection.createIndex({ timestamp: -1 }),
        overrideLogCollection.createIndex({ studentId: 1, timestamp: -1 }),
        classDeliveryCollection.createIndex({ spreadsheetId: 1, environment: 1, date: 1 }, { unique: true }),
        classDeliveryCollection.createIndex({ orgId: 1, environment: 1, date: 1 }),
        overrideApprovalCollection.createIndex({ status: 1, expiresAt: 1 }),
        overrideApprovalCollection.createIndex({ requesterUsername: 1, createdAt: -1 }),
        faceRecognitionLogCollection.createIndex({ orgId: 1, timestamp: -1 }),
        telegramOrgSelectionCollection.createIndex({ chatId: 1 }, { unique: true }),
        telegramDiscoveredGroupCollection.createIndex({ orgId: 1, environment: 1, chatId: 1 }, { unique: true }),
        telegramConnectChallengeCollection.createIndex({ challengeHash: 1 }, { unique: true }),
        telegramConnectChallengeCollection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        telegramPollerLockCollection.createIndex({ expiresAt: 1 }),
    ]);

    OrganizationModel = mongoose.model('Organization', organizationSchema);
    FacialProfileModel = mongoose.model('FacialProfile', facialProfileSchema);
    StudentProfileModel = mongoose.model('StudentProfile', studentProfileSchema);
    AdminModel = mongoose.model('Admin', adminSchema);
    SettingsModel = mongoose.model('Settings', settingsSchema);
    ActivityLogModel = mongoose.model('ActivityLog', activityLogSchema);

    // Seed the legacy hardcoded spreadsheets as built-in organizations so they
    // show up in the multi-org dashboard too, without duplicating Sheets access.
    try {
        await OrganizationModel.updateOne(
            { builtIn: true, spreadsheetId: PRIMARY_SPREADSHEET_ID },
            { $set: { name: '11 - Estrada (Prod)', environment: 'production' }, $setOnInsert: { spreadsheetId: PRIMARY_SPREADSHEET_ID, boysSheet: 'Attendance boys', girlsSheet: 'Attendance girls', builtIn: true } },
            { upsert: true }
        );
        if (TEST_SPREADSHEET_ID) {
            await OrganizationModel.updateOne(
                { builtIn: true, spreadsheetId: TEST_SPREADSHEET_ID },
                { $set: { name: '11 - Estrada (test)', environment: 'test' }, $setOnInsert: { spreadsheetId: TEST_SPREADSHEET_ID, boysSheet: 'Attendance boys', girlsSheet: 'Attendance girls', builtIn: true } },
                { upsert: true }
            );
        }
        const builtIns = await OrganizationModel.find({ builtIn: true }).select('_id').lean();
        await Promise.all(builtIns.map((org) => SettingsModel.updateOne(
            { orgId: String(org._id) },
            { $setOnInsert: { orgId: String(org._id), environments: createDefaultSettingsDocument() } },
            { upsert: true },
        )));
    } catch (err) {
        console.warn('Built-in organization seed skipped:', err.message);
    }

    await refreshDynamicOrgTargets();

    console.log('✅ MongoDB connected to', DB_NAME);

    // Pre-warm roster cache so first scan is instant
    loadRosterIntoCache().catch((err) => console.warn('Roster pre-warm failed:', err.message));
    // Warm the face models without delaying server startup or QR scanning.
    ensureInsightFaceModels().catch(() => {});
    dbReady = true;
}

function describeReplitDbError(err) {
    const message = String(err?.message || err || 'PostgreSQL connection failed.')
        .replace(REPLIT_DATABASE_URL || '\0', '[redacted database URL]')
        .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted database URL]')
        .replace(/\b(password|pass|pwd)=\S+/gi, '$1=[redacted]');
    return message.slice(0, 300);
}

function scheduleReplitDbRetry() {
    if (replitDbRetryTimer || !REPLIT_DATABASE_URL) return;
    replitDbRetryTimer = setTimeout(async () => {
        replitDbRetryTimer = null;
        if (replitDbReady || !REPLIT_DATABASE_URL) return;
        try {
            await connectReplitDb();
        } catch (err) {
            console.warn('Replit Database reconnect failed:', describeReplitDbError(err));
        }
    }, 15000);
    replitDbRetryTimer.unref?.();
}

async function connectReplitDb() {
    if (replitDbConnectPromise) return replitDbConnectPromise;
    replitDbConnectPromise = (async () => {
        if (!REPLIT_DATABASE_URL) {
            replitDbReady = false;
            replitDbLastError = 'DATABASE_URL is missing from this app deployment’s environment.';
            console.warn(`⚠️ Replit Database is unavailable: ${replitDbLastError}`);
            return false;
        }

        if (!replitDbPool) {
            replitDbPool = new Pool({
                connectionString: REPLIT_DATABASE_URL,
                max: 3,
                connectionTimeoutMillis: 10000,
                idleTimeoutMillis: 30000,
                keepAlive: true,
            });
            replitDbPool.on('error', (err) => {
                replitDbReady = false;
                replitDbLastError = describeReplitDbError(err);
                console.error('Replit Database pool error:', replitDbLastError);
                scheduleReplitDbRetry();
            });
        }

        try {
            await replitDbPool.query('SELECT 1');
            replitDbReady = true;
            replitDbLastError = '';
            if (replitDbRetryTimer) {
                clearTimeout(replitDbRetryTimer);
                replitDbRetryTimer = null;
            }
            console.log('✅ Replit Database connected');
            return true;
        } catch (err) {
            replitDbReady = false;
            replitDbLastError = describeReplitDbError(err);
            scheduleReplitDbRetry();
            throw err;
        }
    })();

    try {
        return await replitDbConnectPromise;
    } finally {
        replitDbConnectPromise = null;
    }
}

// Returns individual Manila time components safely via Intl API (no double-conversion bug)
function getManilaComponents(now = new Date()) {
    const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Manila',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false,
    });
    const parts = fmt.formatToParts(now);
    const get = (type) => {
        const p = parts.find((x) => x.type === type);
        return p ? parseInt(p.value, 10) : 0;
    };
    return {
        year: get('year'), month: get('month'), day: get('day'),
        hour: get('hour') % 24, minute: get('minute'), second: get('second'),
    };
}

// Kept for backwards compat with any callers that need a Date object
function getManilaDate() {
    const c = getManilaComponents();
    return new Date(c.year, c.month - 1, c.day, c.hour, c.minute, c.second);
}

function getManilaDateKey(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Manila',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(date);
    const get = (type) => parts.find((part) => part.type === type)?.value || '00';
    const pad = (value) => String(value).padStart(2, '0');
    return `${get('year')}-${pad(get('month'))}-${pad(get('day'))}`;
}

function getTodayDateString() {
    // Use a year-qualified Manila date as the durable key. A month/day-only
    // value lets last year's attendance be mistaken for today's attendance.
    return getManilaDateKey();
}

function getLegacyTodayDateString() {
    return new Date().toLocaleDateString('en-US', {
        timeZone: 'Asia/Manila',
        month: 'short',
        day: 'numeric',
    });
}

function getScanLogDateString() {
    const c = getManilaComponents();
    const pad = (n) => String(n).padStart(2, '0');
    return `${c.year}-${pad(c.month)}-${pad(c.day)}`;
}

function isManilaSaturday() {
    return new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Manila',
        weekday: 'short',
    }).format(new Date()) === 'Sat';
}

function getTodaySheetLabel() {
    // Day-of-month number string for Google Sheets column lookup
    // The sheet uses 1,2,3...31 as column headers in row 6 (DATE_HEADER_ROW)
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Manila', day: 'numeric',
    }).formatToParts(new Date());
    const d = parts.find((p) => p.type === 'day');
    return d ? d.value : String(getManilaComponents().day);
}

function getTimestamp() {
    const c = getManilaComponents();
    const pad = (n) => String(n).padStart(2, '0');
    return `${c.year}-${pad(c.month)}-${pad(c.day)} ${pad(c.hour)}:${pad(c.minute)}:${pad(c.second)}`;
}

function getDisplayTime() {
    return new Date().toLocaleTimeString('en-US', {
        timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hour12: true,
    });
}

function attendanceMarkFromTime() {
    const c = getManilaComponents();
    // Before the 7:31 AM cutoff -> Present. At/after the cutoff -> Late.
    if (c.hour < 7 || (c.hour === 7 && c.minute < 31)) return '/';
    return 'L';
}

function statusTextFromMark(mark) {
    switch (mark) {
        case '/':
            return 'Present';
        case 'L':
            return 'Late';
        case 'X':
            return 'Absent';
        case 'E':
            return 'Excused';
        default:
            return 'Unknown';
    }
}

async function appendScanLogSheet({ date, studentId, name, timeIn, timeOut }, spreadsheetId = null) {
    try {
        const targets = spreadsheetId
            ? getSpreadsheetTargets().filter((t) => t.spreadsheetId === spreadsheetId)
            : getSpreadsheetTargets();
        const row = [date || getScanLogDateString(), name || studentId || '', timeIn || '', timeOut || ''];
        await Promise.all(targets.map(async (target) => {
            await sheetsService.spreadsheets.values.append({
                spreadsheetId: target.spreadsheetId,
                range: `${SCAN_LOG_SHEET}!A:D`,
                valueInputOption: 'USER_ENTERED',
                resource: { values: [row] },
            });
        }));
    } catch (err) {
        console.error('Failed to append scan log to sheet:', err);
    }
}

async function updateScanLogCheckOut({ spreadsheetId, studentName, date, timeOut }) {
    const targets = spreadsheetId
        ? getSpreadsheetTargets().filter((t) => t.spreadsheetId === spreadsheetId)
        : getSpreadsheetTargets();

    for (const target of targets) {
        try {
            const response = await sheetsService.spreadsheets.values.get({
                spreadsheetId: target.spreadsheetId,
                range: `${SCAN_LOG_SHEET}!A:D`,
            });
            const rows = response.data.values || [];
            let targetRowIndex = -1;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
                const row = rows[i];
                const rowDate = String(row[0] || '').trim();
                const rowName = String(row[1] || '').trim();
                const timeIn = String(row[2] || '').trim();
                const timeOut = String(row[3] || '').trim();
                if (rowDate === date && rowName === studentName && !!timeIn && !timeOut) {
                    targetRowIndex = i;
                    break;
                }
            }
            if (targetRowIndex >= 0) {
                const existing = rows[targetRowIndex];
                const nextRow = [
                    String(existing[0] || date || getScanLogDateString()).trim(),
                    String(existing[1] || studentName).trim(),
                    String(existing[2] || '').trim(),
                    String(timeOut || '').trim(),
                ];
                await sheetsService.spreadsheets.values.update({
                    spreadsheetId: target.spreadsheetId,
                    range: `${SCAN_LOG_SHEET}!A${targetRowIndex + 1}:D${targetRowIndex + 1}`,
                    valueInputOption: 'USER_ENTERED',
                    resource: { values: [nextRow] },
                });
                return true;
            }
            console.error(`Cannot record check-out for ${studentName}: no matching check-in row found.`);
        } catch (err) {
            console.error('Failed to update scan log check-out:', err);
        }
    }
    return false;
}

async function applyCheckOutOnly({
    studentName, spreadsheetId, timeOut, reason, source = 'Manual Check Out',
    telegramApprovalRequestId = null, approvedBy = null,
}) {
    const targetSpreadsheetId = spreadsheetId || PRIMARY_SPREADSHEET_ID;
    const sheetEntry = await findStudentInSheets(studentName, targetSpreadsheetId);
    if (!sheetEntry) return { status: 'not_found', message: 'Student not found' };
    if (sheetEntry.ambiguous) return { status: 'ambiguous', message: 'Student name is ambiguous', candidates: sheetEntry.candidates };

    const date = getScanLogDateString();
    const checkOutTime = timeOut || new Date().toLocaleTimeString('en-US', {
        timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hour12: true,
    });
    const updated = await updateScanLogCheckOut({
        spreadsheetId: sheetEntry.spreadsheetId,
        studentName: sheetEntry.studentName,
        date,
        timeOut: checkOutTime,
    });
    if (!updated) {
        return {
            status: 'not_checked_in',
            message: 'Cannot record check-out because no successful check-in exists for this student today.',
        };
    }

    await scanLogCollection.insertOne({
        studentId: sheetEntry.studentId,
        name: sheetEntry.studentName,
        sheet: sheetEntry.sheetName,
        date,
        timeOut: checkOutTime,
        reason: reason || null,
        type: 'Check Out',
        source,
        ...(telegramApprovalRequestId ? { telegramApprovalRequestId, approvedBy } : {}),
        timestamp: new Date(),
    }).catch(() => {});

    return {
        status: 'success',
        name: sheetEntry.studentName,
        timeOut: checkOutTime,
        date,
        attendanceStatus: 'Unchanged',
        note: 'Check-out was recorded to the Scan Logs sheet only; the normal attendance status was not changed.',
    };
}

async function appendOverrideLogSheet({
    spreadsheetId, studentName, studentId, previousStatus, newStatus,
    originalTimestamp, overrideTimestamp, administrator, reason,
    attachmentUrl = null, method = null, orgName = null,
}) {
    const sheetName = 'OVERRIDE LOGS';
    try {
        const targets = spreadsheetId ? getSpreadsheetTargets().filter((t) => t.spreadsheetId === spreadsheetId) : getSpreadsheetTargets();
        await Promise.all(targets.map(async (target) => {
            await sheetsService.spreadsheets.values.append({
                spreadsheetId: target.spreadsheetId,
                range: `'${sheetName.replace(/'/g, "''")}'!A:K`,
                valueInputOption: 'USER_ENTERED',
                resource: {
                    values: [[
                        studentName || '',
                        studentId || studentName || '',
                        previousStatus || '',
                        newStatus || '',
                        originalTimestamp || '',
                        overrideTimestamp ? new Date(overrideTimestamp).toLocaleString('en-US', { timeZone: 'Asia/Manila' }) : '',
                        administrator || '',
                        reason || '',
                        method || 'Manual Override',
                        orgName || (target.orgName || ''),
                        attachmentUrl || '',
                    ]],
                },
            });
        }));
    } catch (err) {
        console.error('Failed to append override log to sheet:', err);
    }
}

// Embed colors keyed by attendance mark, per the notification spec.
const STATUS_COLORS = { '/': 0x2ecc71, L: 0xe67e22, E: 0xf1c40f, X: 0xe74c3c };
const DEFAULT_EMBED_COLOR = 0x95a5a6;
const MARK_LABELS = { '/': 'Present', L: 'Late', E: 'Excused', X: 'Absent' };

const DISCORD_BOT_TOKEN = firstConfiguredEnv('DISCORD_BOT_TOKEN', 'DISCORD_TOKEN');
const DISCORD_CHANNEL_ID = firstConfiguredEnv('DISCORD_CHANNEL_ID');
const DISCORD_GUILD_NAME = firstConfiguredEnv('DISCORD_GUILD_NAME') || "Yozpyr's Server";
const TELEGRAM_BOT_TOKEN = firstConfiguredEnv('TELEGRAM_BOT_TOKEN', 'TELEGRAM_TOKEN');
const TELEGRAM_CHAT_ID = firstConfiguredEnv('TELEGRAM_CHAT_ID');
let discordBotClient = null;
let discordBotReadyPromise = null;
let telegramBotReadyPromise = null;
let telegramPolling = false;
let telegramPollingPaused = false;
let telegramPollingPromise = null;
let telegramPollingAbortController = null;
let telegramPollerRetryTimer = null;
let telegramUpdateOffset = 0;
let telegramChatId = TELEGRAM_CHAT_ID || null;
let telegramBotUsername = '';
let telegramBotId = null;
let telegramPollingLastError = '';
const telegramDiscoveredGroupCache = new Map();

async function logDiscordFailure(context, err) {
    console.error(`Discord bot notification failed (${context}):`, err && err.message ? err.message : err);
    try {
        await notificationFailureCollection.insertOne({ context, error: String(err && err.message ? err.message : err), timestamp: new Date() });
    } catch (_) { /* best-effort only */ }
}

function ensureDiscordBot() {
    if (discordBotReadyPromise) return discordBotReadyPromise;
    if (!DISCORD_BOT_TOKEN) {
        console.warn('Discord bot notifications are disabled until DISCORD_BOT_TOKEN is configured.');
        discordBotReadyPromise = Promise.resolve(false);
        return discordBotReadyPromise;
    }

    // Slash commands only need the Guilds intent; this avoids Discord's
    // privileged Message Content intent.
    discordBotClient = new Client({ intents: [GatewayIntentBits.Guilds] });
    const client = discordBotClient;
    let readyTimeout;
    const readyPromise = new Promise((resolve, reject) => {
        client.once('clientReady', () => {
            clearTimeout(readyTimeout);
            resolve();
        });
        readyTimeout = setTimeout(() => reject(new Error('Timed out waiting for Discord to become ready.')), 20000);
        readyTimeout.unref?.();
    });
    discordBotClient.once('clientReady', async () => {
        console.log(`✅ Discord bot connected as ${discordBotClient.user.tag}`);
        if (discordBotClient.guilds.cache.size === 0) {
            console.warn('⚠️ Discord bot is authenticated but is not installed in any server. Invite it to the target server to activate notifications and slash commands.');
        }
        registerDiscordCommands().catch((err) => logDiscordFailure('discord-command-registration', err));
        try {
            const channel = await getDiscordChannel();
            console.log(`✅ Discord notification target ready: ${channel.guild.name} / #${channel.name}`);
        } catch (err) {
            await logDiscordFailure('discord-target-check', err);
        }
    });
    discordBotClient.on('guildCreate', (guild) => {
        console.log(`✅ Discord bot joined server: ${guild.name}`);
        registerDiscordCommands()
            .then(() => getDiscordChannel())
            .then((channel) => console.log(`✅ Discord command and notification target ready: ${channel.guild.name} / #${channel.name}`))
            .catch((err) => logDiscordFailure('discord-server-setup', err));
    });
    discordBotClient.on('error', (err) => logDiscordFailure('discord-client', err));
    discordBotClient.on('interactionCreate', async (interaction) => {
        if (!interaction.isChatInputCommand() || interaction.commandName !== 'absent') return;
        try {
            const reply = stripTelegramFormatting(await buildAttendanceCommandResponse('absent', []));
            const chunks = splitDiscordText(reply);
            await interaction.reply({ content: chunks[0], ephemeral: false });
            for (const chunk of chunks.slice(1)) await interaction.followUp({ content: chunk, ephemeral: false });
        } catch (err) {
            await logDiscordFailure('discord-absent-command', err);
            const message = 'Unable to read the attendance sheets right now.';
            if (interaction.replied || interaction.deferred) await interaction.followUp({ content: message, ephemeral: true });
            else await interaction.reply({ content: message, ephemeral: true });
        }
    });
    discordBotReadyPromise = Promise.all([
        client.login(DISCORD_BOT_TOKEN),
        readyPromise,
    ])
        .then(() => true)
        .catch(async (err) => {
            await logDiscordFailure('bot-login', err);
            clearTimeout(readyTimeout);
            if (discordBotClient === client) {
                discordBotClient = null;
                try {
                    await client.destroy();
                } catch (cleanupError) {
                    await logDiscordFailure('discord-client-cleanup', cleanupError);
                }
            }
            discordBotReadyPromise = null;
            return false;
        });
    return discordBotReadyPromise;
}

function splitDiscordText(text, maxLength = 1900) {
    const source = String(text || '');
    if (source.length <= maxLength) return [source];
    const chunks = [];
    let current = '';
    for (const line of source.split('\n')) {
        const candidate = current ? `${current}\n${line}` : line;
        if (candidate.length <= maxLength) {
            current = candidate;
            continue;
        }
        if (current) chunks.push(current);
        current = line;
    }
    if (current) chunks.push(current);
    return chunks;
}

async function registerDiscordCommands() {
    if (!discordBotClient) return;
    const command = {
        name: 'absent',
        description: 'List students marked X in the attendance sheets today',
    };
    for (const guild of discordBotClient.guilds.cache.values()) {
        const commands = await guild.commands.fetch();
        const existing = commands.find((item) => item.name === command.name);
        if (existing) await existing.edit(command);
        else await guild.commands.create(command);
    }
}

async function getDiscordChannel() {
    if (!discordBotClient) return null;
    let channel = null;
    const normalizeGuildName = (value) => String(value || '')
        .toLowerCase()
        .replace(/[’'`]/g, '')
        .replace(/[^a-z0-9]+/g, '');
    if (DISCORD_CHANNEL_ID) {
        channel = await discordBotClient.channels.fetch(DISCORD_CHANNEL_ID);
    } else {
        const expectedName = normalizeGuildName(DISCORD_GUILD_NAME);
        const guild = discordBotClient.guilds.cache.find((item) => normalizeGuildName(item.name) === expectedName);
        if (!guild) throw new Error(`Discord bot is not a member of "${DISCORD_GUILD_NAME}". Invite it to that server before sending attendance notifications.`);
        const channels = await guild.channels.fetch();
        channel = channels.find((item) => item && item.isTextBased() && item.viewable && item.permissionsFor(discordBotClient.user)?.has('SendMessages'));
    }
    if (!channel || !channel.isTextBased() || !channel.guild) {
        throw new Error('Configured Discord channel is unavailable or is not a server text channel.');
    }
    if (!channel.permissionsFor(discordBotClient.user)?.has('SendMessages')) {
        throw new Error('The Discord bot does not have permission to send messages in the configured channel.');
    }
    if (!DISCORD_CHANNEL_ID && normalizeGuildName(channel.guild.name) !== normalizeGuildName(DISCORD_GUILD_NAME)) {
        throw new Error(`Configured Discord channel is not in "${DISCORD_GUILD_NAME}".`);
    }
    return channel;
}

async function sendDiscordBotMessage({ embed, fileBuffer = null, fileName = null, context = 'notification' } = {}) {
    if (!(await ensureDiscordBot()) || !discordBotClient) return false;
    try {
        const channel = await getDiscordChannel();
        const files = fileBuffer
            ? [new AttachmentBuilder(fileBuffer, { name: fileName || 'attendance-attachment' })]
            : [];
        await channel.send({
            embeds: [new EmbedBuilder(embed)],
            files,
        });
        return true;
    } catch (err) {
        await logDiscordFailure(context, err);
        return false;
    }
}

async function sendDiscordWebhookFallback({
    embed,
    fileBuffer = null,
    fileName = null,
    orgId,
    environment = 'production',
    notificationType = 'attendance',
    context = 'notification',
} = {}) {
    if (!orgId || !SettingsModel) return false;
    const settings = await getOrganizationSettings(orgId, environment);
    const notificationSettings = settings.notifications || DEFAULT_SETTINGS.notifications;
    const webhook = settings.discordWebhook || {};
    if (notificationSettings.webhookFallback === false || webhook.enabled !== true || !webhook.url) return false;
    if (!/^https:\/\/discord(?:app)?\.com\/api\/webhooks\//i.test(webhook.url)) {
        await logDiscordFailure(`discord-webhook-fallback-${context}`, new Error('Configured Discord webhook URL is invalid.'));
        return false;
    }
    if (webhook.notificationTypes?.[notificationType] === false) return false;

    const retryCount = Math.min(5, Math.max(0, Number(webhook.retryCount) || 0));
    const retryDelay = Math.min(10000, Math.max(0, Number(webhook.retryDelay) || 0));
    let lastError = null;
    for (let attempt = 0; attempt <= retryCount; attempt += 1) {
        try {
            const payload = {
                embeds: [embed],
                allowed_mentions: { parse: [] },
            };
            const options = { method: 'POST' };
            if (fileBuffer) {
                const form = new FormData();
                form.append('payload_json', JSON.stringify(payload));
                form.append('files[0]', fileBuffer, { filename: fileName || 'attendance-attachment' });
                options.body = form;
                options.headers = form.getHeaders();
            } else {
                options.headers = { 'Content-Type': 'application/json' };
                options.body = JSON.stringify(payload);
            }
            const response = await fetch(webhook.url, options);
            if (!response.ok) throw new Error(`Discord webhook returned HTTP ${response.status}.`);
            return true;
        } catch (err) {
            lastError = err;
            if (attempt < retryCount && retryDelay) {
                await new Promise((resolve) => setTimeout(resolve, retryDelay));
            }
        }
    }
    await logDiscordFailure(`discord-webhook-fallback-${context}`, lastError || new Error('Discord webhook delivery failed.'));
    return false;
}

function telegramApiUrl(method) {
    return `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`;
}

function safeTelegramError(err) {
    const message = String(err?.message || err || 'Telegram request failed.');
    return TELEGRAM_BOT_TOKEN ? message.split(TELEGRAM_BOT_TOKEN).join('[redacted]') : message;
}

async function telegramApi(method, params = {}, requestOptions = {}) {
    const response = await fetch(telegramApiUrl(method), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        ...requestOptions,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
        throw new Error(data.description || `Telegram API ${method} failed (${response.status})`);
    }
    return data.result;
}

function escapeTelegramHtml(value) {
    return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function telegramFields(fields = []) {
    return fields.map((field) => `<b>${escapeTelegramHtml(field.name)}:</b> ${escapeTelegramHtml(field.value)}`).join('\n');
}

function splitTelegramText(text, maxLength = 3900) {
    const source = String(text || '');
    if (source.length <= maxLength) return [source];
    const chunks = [];
    let current = '';
    for (const line of source.split('\n')) {
        const candidate = current ? `${current}\n${line}` : line;
        if (candidate.length <= maxLength) {
            current = candidate;
            continue;
        }
        if (current) chunks.push(current);
        if (line.length <= maxLength) {
            current = line;
            continue;
        }
        for (let start = 0; start < line.length; start += maxLength) {
            chunks.push(line.slice(start, start + maxLength));
        }
        current = '';
    }
    if (current) chunks.push(current);
    return chunks;
}

async function sendTelegramBotMessage(text, chatId = telegramChatId, options = {}) {
    if (!(await ensureTelegramBot()) || !chatId) return false;
    try {
        const chunks = splitTelegramText(text);
        for (let index = 0; index < chunks.length; index += 1) {
            await telegramApi('sendMessage', {
                chat_id: chatId,
                text: chunks[index],
                parse_mode: 'HTML',
                disable_web_page_preview: true,
                ...(index === 0 && options.reply_markup ? { reply_markup: options.reply_markup } : {}),
            });
        }
        return true;
    } catch (err) {
        await logDiscordFailure('telegram-message', err);
        return false;
    }
}

const TELEGRAM_OVERRIDE_APPROVAL_TTL_MS = 15 * 60 * 1000;

function getTelegramAdminIdSet(value) {
    const values = Array.isArray(value) ? value : String(value || '').split(',');
    return new Set(values.map((item) => String(item || '').trim()).filter(Boolean));
}

function createOverridePayloadHash(actionType, payload, file = null) {
    const hash = crypto.createHash('sha256');
    hash.update(JSON.stringify({ actionType, payload }));
    if (file?.buffer) hash.update(file.buffer);
    return hash.digest('hex');
}

async function getTelegramOverrideConfig(orgId, environment) {
    const settings = await getOrganizationSettings(orgId, environment);
    const config = settings?.telegramBot || {};
    const groupId = String(config.adminGroupId || config.chatId || '').trim();
    return { groupId, adminIds: getTelegramAdminIdSet(config.adminUserIds) };
}

async function rememberTelegramGroup(chat, orgId, environment) {
    if (!chat || !['group', 'supergroup'].includes(chat.type)
        || chat.id === undefined || chat.id === null || !orgId || !environment) {
        return null;
    }
    const now = new Date();
    const group = {
        chatId: String(chat.id),
        orgId: String(orgId),
        environment: String(environment),
        title: String(chat.title || chat.username || `Telegram ${chat.type}`).slice(0, 200),
        type: chat.type,
        lastSeenAt: now,
    };
    try {
        await telegramDiscoveredGroupCollection.updateOne(
            { orgId: group.orgId, environment: group.environment, chatId: group.chatId },
            { $set: group, $setOnInsert: { firstSeenAt: now } },
            { upsert: true },
        );
    } catch (err) {
        console.warn('Could not save discovered Telegram group:', err.message);
        return null;
    }
    const cacheKey = `${group.orgId}:${group.environment}:${group.chatId}`;
    telegramDiscoveredGroupCache.set(cacheKey, group);
    return group;
}

async function getTelegramDiscoveredGroups(orgId, environment) {
    const filter = { orgId: String(orgId), environment: String(environment) };
    let storedGroups = [];
    try {
        storedGroups = await telegramDiscoveredGroupCollection.find(filter)
            .sort({ lastSeenAt: -1 })
            .limit(50)
            .toArray();
    } catch (err) {
        console.warn('Could not load discovered Telegram groups:', err.message);
    }
    const groupsById = new Map(storedGroups.map((group) => [String(group.chatId), group]));
    for (const group of telegramDiscoveredGroupCache.values()) {
        if (group.orgId === filter.orgId && group.environment === filter.environment) {
            groupsById.set(String(group.chatId), group);
        }
    }
    return [...groupsById.values()]
        .sort((left, right) => new Date(right.lastSeenAt || 0) - new Date(left.lastSeenAt || 0))
        .slice(0, 50);
}

function approvalError(message, status = 503) {
    const error = new Error(message);
    error.statusCode = status;
    return error;
}

async function createTelegramOverrideApproval({
    req,
    orgCtx,
    actionType,
    payloadHash,
    summary,
    reason,
}) {
    if (!dbReady || !overrideApprovalCollection) {
        throw approvalError('Telegram authorization is unavailable because the database is not connected.');
    }
    if (!(await ensureTelegramBot())) {
        throw approvalError('Telegram authorization is unavailable because the bot is not connected.');
    }

    const { groupId } = await getTelegramOverrideConfig(orgCtx.orgId, orgCtx.environment);
    if (!groupId) {
        throw approvalError('Telegram approval group is not set. In Settings > Telegram Bot, generate a group code, add the bot to a Telegram group (not a broadcast channel), send the displayed command there, then refresh and select that group.');
    }
    const group = await telegramApi('getChat', { chat_id: groupId });
    if (!['group', 'supergroup'].includes(group.type)) {
        throw approvalError('The configured Telegram administrator chat must be a group or supergroup.');
    }

    const requestId = crypto.randomUUID().replace(/-/g, '');
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + TELEGRAM_OVERRIDE_APPROVAL_TTL_MS);
    const orgName = orgCtx.orgName || 'Organization';
    const boundedSummary = String(summary || '').slice(0, 1400);
    const boundedReason = String(reason || '').slice(0, 700);
    const request = {
        _id: requestId,
        actionType,
        payloadHash,
        summary: boundedSummary,
        reason: boundedReason || null,
        requesterUsername: req.admin.username,
        requesterName: String(req.admin.name || req.admin.username).slice(0, 100),
        orgId: orgCtx.orgId || null,
        orgName,
        spreadsheetId: orgCtx.spreadsheetId,
        environment: orgCtx.environment,
        telegramGroupId: String(groupId),
        status: 'pending',
        createdAt,
        expiresAt,
    };
    await overrideApprovalCollection.insertOne(request);

    const summaryName = String(boundedSummary || '').split(':')[0].trim();
    const message = [
        `Administrator: ${escapeTelegramHtml(request.requesterName || 'Unknown')} is requesting to override ${escapeTelegramHtml(summaryName || 'student')}`,
        boundedReason ? `<b>Reason:</b> ${escapeTelegramHtml(boundedReason)}` : '',
        `<b>Organization:</b> ${escapeTelegramHtml(orgName)} (${escapeTelegramHtml(orgCtx.environment)})`,
        '',
        'A Telegram group administrator, please review. The first authorized Yes or No decides this request.',
    ].filter(Boolean).join('\n');

    try {
        const sent = await telegramApi('sendMessage', {
            chat_id: groupId,
            text: message,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: {
                inline_keyboard: [[
                    { text: 'Yes — approve', callback_data: `override:${requestId}:yes` },
                    { text: 'No — reject', callback_data: `override:${requestId}:no` },
                ]],
            },
        });
        await overrideApprovalCollection.updateOne(
            { _id: requestId },
            { $set: { telegramMessageId: sent.message_id } },
        );
    } catch (err) {
        await overrideApprovalCollection.updateOne(
            { _id: requestId },
            { $set: { status: 'delivery_failed', deliveryError: err.message, completedAt: new Date() } },
        );
        throw approvalError(`Could not send the Telegram authorization request: ${err.message}`);
    }

    const telegramUrl = group.username
        ? `https://t.me/${encodeURIComponent(group.username)}/${sent.message_id}`
        : String(groupId).startsWith('-100')
            ? `https://t.me/c/${String(groupId).slice(4)}/${sent.message_id}`
            : `tg://openmessage?chat_id=${encodeURIComponent(groupId)}&message_id=${encodeURIComponent(sent.message_id)}`;
    return { requestId, expiresAt, telegramUrl };
}

async function beginOrResumeTelegramOverride(req, orgCtx, actionType, payloadHash, summary, reason) {
    const requestId = String(req.headers['x-override-approval-id'] || '').trim();
    if (!requestId) {
        const section36 = await getSection36Settings(orgCtx.orgId, orgCtx.environment);
        if (!getSection36FeatureStatus(section36, 'overrideAuthorisation', true)) {
            return { authorized: true, requestId: null, decisionBy: null };
        }
        return {
            pending: true,
            ...(await createTelegramOverrideApproval({ req, orgCtx, actionType, payloadHash, summary, reason })),
        };
    }

    const request = await overrideApprovalCollection.findOne({ _id: requestId });
    const sameOrg = request && (
        request.orgId
            ? String(request.orgId) === String(orgCtx.orgId)
            : String(request.spreadsheetId) === String(orgCtx.spreadsheetId)
    );
    if (!request || !sameOrg || request.environment !== orgCtx.environment
        || request.requesterUsername !== req.admin.username
        || request.actionType !== actionType || request.payloadHash !== payloadHash) {
        throw approvalError('This Telegram authorization does not match the override request.', 403);
    }
    if (request.status === 'completed') return { completedResult: request.result };
    if (['pending', 'approved'].includes(request.status) && request.expiresAt <= new Date()) {
        await overrideApprovalCollection.updateOne(
            { _id: requestId, status: request.status },
            { $set: { status: 'expired', completedAt: new Date() } },
        );
        throw approvalError('The Telegram authorization request expired. Please submit it again.', 409);
    }
    if (request.status !== 'approved') {
        const messages = {
            rejected: 'The Telegram administrators rejected this override.',
            expired: 'The Telegram authorization request expired. Please submit it again.',
            applying: 'This authorized override is already being applied.',
            failed: 'The authorized override previously failed. Submit a new request.',
            delivery_failed: 'The Telegram authorization message could not be delivered.',
        };
        throw approvalError(messages[request.status] || 'This override has not been authorized in Telegram.', 409);
    }

    const claimed = await overrideApprovalCollection.updateOne(
        { _id: requestId, status: 'approved' },
        { $set: { status: 'applying', applicationStartedAt: new Date() } },
    );
    if (!claimed.modifiedCount) {
        throw approvalError('This authorized override is already being applied.', 409);
    }
    return { requestId, decisionBy: request.decisionBy || null };
}

function respondWithTelegramAuthorization(res, authorization) {
    if (authorization.pending) {
        return res.status(202).json({
            status: 'pending_authorization',
            requestId: authorization.requestId,
            expiresAt: authorization.expiresAt,
            telegramUrl: authorization.telegramUrl,
            message: 'Waiting for an administrator to approve this override in Telegram.',
        });
    }
    if (Object.prototype.hasOwnProperty.call(authorization, 'completedResult')) {
        return res.json(authorization.completedResult);
    }
    return null;
}

async function completeTelegramOverrideRequest(requestId, status, result = null, error = null) {
    if (!requestId) return;
    const update = {
        status,
        completedAt: new Date(),
    };
    if (result) update.result = result;
    if (error) update.applicationError = String(error.message || error).slice(0, 500);
    await overrideApprovalCollection.updateOne({ _id: requestId }, { $set: update });
}

async function isTelegramOverrideApprover(from, request) {
    const userId = String(from?.id || '');
    if (!userId) return false;

    try {
        const { adminIds } = await getTelegramOverrideConfig(request.orgId, request.environment);
        if (adminIds.has(userId)) return true;
    } catch (err) {
        console.warn('Could not load Telegram override administrator IDs:', err.message);
    }

    try {
        const admins = await telegramApi('getChatAdministrators', { chat_id: request.telegramGroupId });
        return admins.some((admin) => String(admin.user?.id || '') === userId);
    } catch (err) {
        console.warn('Could not verify Telegram group administrator:', err.message);
        return false;
    }
}

async function handleTelegramOverrideApproval(callback) {
    const callbackData = String(callback.data || '');
    const match = callbackData.match(/^override:([a-f0-9]{32}):(yes|no)$/i);
    const chat = callback.message?.chat;
    const answer = async (text) => telegramApi('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: String(text || '').slice(0, 180),
        show_alert: true,
    }).catch(() => {});
    if (!match || !chat || !['group', 'supergroup'].includes(chat.type)) {
        await answer('This authorization button is invalid.');
        return;
    }

    const [, requestId, choice] = match;
    const request = await overrideApprovalCollection.findOne({ _id: requestId });
    if (!request || String(chat.id) !== String(request.telegramGroupId)) {
        await answer('This request does not belong to this group.');
        return;
    }
    if (request.status !== 'pending') {
        await answer(`This request is already ${request.status}.`);
        return;
    }
    const now = new Date();
    if (request.expiresAt <= now) {
        await overrideApprovalCollection.updateOne(
            { _id: requestId, status: 'pending' },
            { $set: { status: 'expired', completedAt: now } },
        );
        await answer('This authorization request has expired.');
        return;
    }
    if (!(await isTelegramOverrideApprover(callback.from, request))) {
        await answer('Only an authorized administrator can decide this request.');
        return;
    }

    const status = choice.toLowerCase() === 'yes' ? 'approved' : 'rejected';
    const voter = callback.from?.username
        ? `@${callback.from.username}`
        : [callback.from?.first_name, callback.from?.last_name].filter(Boolean).join(' ') || 'Administrator';
    const updated = await overrideApprovalCollection.updateOne(
        { _id: requestId, status: 'pending', expiresAt: { $gt: now } },
        { $set: { status, decisionBy: voter, decisionUserId: String(callback.from.id), decisionAt: now } },
    );
    if (!updated.modifiedCount) {
        await answer('Another administrator already decided this request.');
        return;
    }

    const summaryText = String(request.summary || '').trim();
    const parsedStudentName = summaryText.includes(':') ? summaryText.split(':')[0].trim() : summaryText;
    const parsedStatus = summaryText.includes('→') ? summaryText.split('→').pop().trim() : (status === 'approved' ? 'approved' : 'rejected');
    await answer(status === 'approved' ? `${parsedStudentName || 'Student'} has been overridden to ${parsedStatus}.` : `${parsedStudentName || 'Student'} was not overridden.`);
    const originalText = callback.message?.text || 'Administrator request';
    const decisionText = status === 'approved'
        ? `\n\n${escapeTelegramHtml(parsedStudentName || 'Student')} has been overridden to ${escapeTelegramHtml(parsedStatus || 'approved')}.`
        : `\n\n${escapeTelegramHtml(parsedStudentName || 'Student')} was not overridden.`;
    await telegramApi('editMessageText', {
        chat_id: chat.id,
        message_id: callback.message.message_id,
        text: `${originalText}${decisionText}`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] },
    }).catch((err) => logDiscordFailure('telegram-override-approval-edit', err));
}

function getTelegramOrganizationKeyboard(selectedOrgId = null) {
    const rows = ALL_ORG_META.map((org) => [{
        text: `${String(org.orgName || org.name || 'Organization')}${org.orgId === selectedOrgId ? ' ✓' : ''}`.slice(0, 64),
        callback_data: `orgselect:${org.orgId}`,
    }]);
    return { inline_keyboard: rows };
}

async function getTelegramSelectedOrganization(chatId) {
    if (!dbReady || !chatId) return null;
    const selection = await telegramOrgSelectionCollection.findOne({ chatId: String(chatId) });
    return ALL_ORG_META.find((org) => org.orgId === String(selection?.orgId || '')) || null;
}

async function buildTelegramOrganizationPrompt(chatId) {
    if (!dbReady || !ALL_ORG_META.length) {
        return { text: 'Organizations are not available yet. Please try again in a moment.' };
    }
    const selected = await getTelegramSelectedOrganization(chatId);
    return {
        text: [
            '<b>Choose the organization for Telegram logs</b>',
            selected ? `Current selection: ${escapeTelegramHtml(selected.name)}` : 'No organization selected yet.',
            'This selection applies only to /logs and /overrides in this Telegram group.',
        ].join('\n'),
        reply_markup: getTelegramOrganizationKeyboard(selected?.orgId || null),
    };
}

async function buildTelegramOverrideLogsResponse(chatId) {
    if (!dbReady) return 'The database is not connected yet. Please try again shortly.';
    const organization = await getTelegramSelectedOrganization(chatId);
    if (!organization) return 'Select an organization first with /org.';

    const logs = await overrideLogCollection.find({
        orgId: organization.orgId,
        environment: 'production',
    }).sort({ timestamp: -1 }).limit(10).toArray();
    if (!logs.length) {
        return `<b>Recent attendance logs — ${escapeTelegramHtml(organization.name)}</b>\nNo override logs were found.`;
    }

    const lines = [
        `<b>Recent attendance logs — ${escapeTelegramHtml(organization.name)}</b>`,
        ...logs.map((log, index) => {
            const timestamp = log.timestamp
                ? new Date(log.timestamp).toLocaleString('en-US', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' })
                : 'Time unavailable';
            const oldStatus = log.oldStatus || log.oldMark || 'Unmarked';
            const newStatus = log.newStatus || log.newMark || 'Unmarked';
            return [
                `${index + 1}. <b>${escapeTelegramHtml(log.studentName || log.studentId || 'Unknown student')}</b>`,
                `${escapeTelegramHtml(timestamp)} · ${escapeTelegramHtml(log.moderator || 'Unknown administrator')}`,
                `${escapeTelegramHtml(oldStatus)} → ${escapeTelegramHtml(newStatus)}`,
                log.reason ? `Reason: ${escapeTelegramHtml(log.reason)}` : '',
            ].filter(Boolean).join('\n');
        }),
    ];
    return lines.join('\n\n');
}

async function sendTelegramBotDocument({ fileBuffer, fileName, caption = '', chatId = telegramChatId } = {}) {
    if (!(await ensureTelegramBot()) || !chatId || !fileBuffer) return false;
    try {
        const form = new FormData();
        form.append('chat_id', String(chatId));
        form.append('document', fileBuffer, fileName || 'attendance-attachment');
        form.append('caption', String(caption).slice(0, 1024));
        const response = await fetch(telegramApiUrl('sendDocument'), { method: 'POST', body: form, headers: form.getHeaders() });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) throw new Error(data.description || `Telegram document upload failed (${response.status})`);
        return true;
    } catch (err) {
        await logDiscordFailure('telegram-document', err);
        return false;
    }
}

function getBotCommandTarget() {
    return getSpreadsheetTargets().find((target) => target.spreadsheetId === PRIMARY_SPREADSHEET_ID) || getSpreadsheetTargets()[0] || null;
}

async function buildAttendanceCommandResponse(command, args, platform = null) {
    const target = getBotCommandTarget();
    if (!target) return 'Attendance data is not configured.';
    const normalized = String(command || '').toLowerCase();
    if (normalized === 'help' || normalized === 'start') {
        return [
            '<b>Attendance bot commands</b>',
            '/today or /summary — current attendance counts',
            '/student &lt;ID or name&gt; — today’s student status',
            '/absent — list every student marked X in the sheets today',
            ...(platform === 'telegram' ? [
                '/org — select the organization for Telegram logs',
                '/logs or /overrides — show recent overrides for the selected organization',
            ] : []),
            '/help — show this help',
        ].join('\n');
    }
    if (normalized === 'today' || normalized === 'summary') {
        const summary = await computeAttendanceSummary(target.spreadsheetId);
        return [
            `<b>Attendance summary — ${escapeTelegramHtml(getTodayDateString())}</b>`,
            `Present: ${summary.present}`,
            `Late: ${summary.late}`,
            `Excused: ${summary.excused}`,
            `Absent: ${summary.absent}`,
            `Unmarked: ${summary.unmarked}`,
            `Total: ${summary.total}`,
            `Attendance rate: ${summary.percentage}%`,
        ].join('\n');
    }
    if (normalized === 'absent') {
        const absentStudents = await listAbsentStudentsFromSheets(target.spreadsheetId);
        if (absentStudents.length === 0) {
            return `<b>Absent — ${escapeTelegramHtml(getTodayDateString())}</b>\nNo students are marked X in the sheets today.`;
        }
        return [
            `<b>Absent — ${escapeTelegramHtml(getTodayDateString())}</b>`,
            `Students marked X in the sheets: ${absentStudents.length}`,
            ...absentStudents.map((studentName, index) => `${index + 1}. ${escapeTelegramHtml(studentName)}`),
        ].join('\n');
    }
    if (normalized === 'student' || normalized === 'status') {
        const query = args.join(' ').trim();
        if (!query) return 'Usage: /student <ID or name>';
        const entry = await findStudentInSheets(query, target.spreadsheetId);
        if (!entry) return `No student matched “${escapeTelegramHtml(query)}”.`;
        if (entry.ambiguous) {
            return `Multiple students matched. Please use the exact ID or choose: ${entry.candidates.map((candidate) => escapeTelegramHtml(candidate.studentName || candidate.name)).join(', ')}`;
        }
        const record = await findAttendanceRecord(entry.studentId, target.spreadsheetId);
        const today = getTodayDateString();
        const todayEntry = record && (record.attendanceHistory || []).find((item) => item.date === today);
        const mark = todayEntry && todayEntry.mark;
        return [
            `<b>${escapeTelegramHtml(entry.studentName)}</b>`,
            `ID/LRN: ${escapeTelegramHtml(entry.studentId)}`,
            `Status: ${escapeTelegramHtml(mark ? MARK_LABELS[mark] || mark : 'Unmarked')}`,
            todayEntry && todayEntry.timeIn ? `Time: ${escapeTelegramHtml(todayEntry.timeIn)}` : '',
        ].filter(Boolean).join('\n');
    }
    if (normalized === 'override') {
        const section36 = await getSection36Settings();
        if (!getSection36FeatureStatus(section36, 'telegramOverrideRequests', true)) {
            return 'Telegram override requests are disabled for this organisation/environment.';
        }
        return 'Usage: /override <student-name> <status> — for example: /override Juan Dela Cruz Present';
    }
    return 'Unknown command. Use /help.';
}

async function listAbsentStudentsFromSheets(spreadsheetId) {
    const marks = await readTodaySheetMarks(spreadsheetId, getTodaySheetLabel());
    const seen = new Set();
    return [...marks.values()]
        .filter((entry) => entry.mark === 'X' && entry.student && entry.student.studentName)
        .map((entry) => entry.student.studentName)
        .filter((studentName) => {
            const key = studentName.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        })
        .sort((left, right) => left.localeCompare(right));
}

async function handleBotCommand(rawText, sourceName, platform) {
    if (!rawText) return null;
    const prefix = platform === 'discord' ? '!' : '/';
    if (!String(rawText).trim().startsWith(prefix)) return null;
    const parts = String(rawText).trim().slice(prefix.length).split(/\s+/);
    const command = (parts.shift() || '').split('@')[0];
    if (!command) return null;
    if (platform === 'discord' && sourceName !== DISCORD_GUILD_NAME) return null;
    const reply = await buildAttendanceCommandResponse(command, parts, platform);
    return platform === 'discord' ? stripTelegramFormatting(reply) : reply;
}

async function handleTelegramUpdate(update) {
    if (update && update.callback_query) {
        const callback = update.callback_query;
        const chat = callback.message && callback.message.chat;
        const callbackData = String(callback.data || '');
        if (callbackData.startsWith('override:')) {
            try {
                await handleTelegramOverrideApproval(callback);
            } catch (err) {
                await logDiscordFailure('telegram-override-approval', err);
                await telegramApi('answerCallbackQuery', {
                    callback_query_id: callback.id,
                    text: 'Could not process this authorization vote.',
                    show_alert: true,
                }).catch(() => {});
            }
            return;
        }
        let answerText = 'Selection was not applied.';
        let selectedOrg = null;
        try {
            if (!chat || !['group', 'supergroup'].includes(chat.type)
                || String(chat.id) !== String(telegramChatId)
                || !callbackData.startsWith('orgselect:')) {
                answerText = 'Use organization selection in the configured Telegram group.';
            } else {
                const orgId = callbackData.slice('orgselect:'.length);
                selectedOrg = ALL_ORG_META.find((org) => org.orgId === orgId) || null;
                if (!dbReady || !selectedOrg) {
                    answerText = 'That organization is no longer available. Run /org again.';
                } else {
                    await telegramOrgSelectionCollection.updateOne(
                        { chatId: String(chat.id) },
                        {
                            $set: {
                                chatId: String(chat.id),
                                orgId: selectedOrg.orgId,
                                orgName: selectedOrg.name,
                                selectedBy: callback.from?.username || callback.from?.id || null,
                                updatedAt: new Date(),
                            },
                        },
                        { upsert: true },
                    );
                    answerText = `${selectedOrg.name} selected for Telegram logs.`;
                }
            }
            await telegramApi('answerCallbackQuery', {
                callback_query_id: callback.id,
                text: answerText.slice(0, 180),
            }).catch(() => {});
            if (selectedOrg && chat && String(chat.id) === String(telegramChatId)) {
                await telegramApi('editMessageText', {
                    chat_id: chat.id,
                    message_id: callback.message.message_id,
                    text: `<b>${escapeTelegramHtml(selectedOrg.name)}</b> is now selected for /logs and /overrides in this group.`,
                    parse_mode: 'HTML',
                    reply_markup: { inline_keyboard: [] },
                }).catch((err) => logDiscordFailure('telegram-org-selection-edit', err));
            }
        } catch (err) {
            await logDiscordFailure('telegram-org-selection', err);
            await telegramApi('answerCallbackQuery', {
                callback_query_id: callback.id,
                text: 'Could not save the organization selection.',
            }).catch(() => {});
        }
        return;
    }

    const message = update && update.message;
    if (!message || !message.chat) return;
    const chatType = message.chat.type;
    if (!['group', 'supergroup'].includes(chatType)) return;

    const text = String(message.text || '').trim();
    if (!telegramChatId) {
        telegramChatId = String(message.chat.id);
        console.log(`✅ Telegram group discovered: ${message.chat.title || telegramChatId}`);
    }
    const commandParts = text.startsWith('/') ? text.slice(1).split(/\s+/) : [];
    const commandToken = (commandParts[0] || '').split('@')[0].toLowerCase();
    if (commandToken === 'connect') {
        const code = String(commandParts[1] || '').trim().toUpperCase();
        if (!code) {
            const connectCommand = `/connect${telegramBotUsername ? `@${telegramBotUsername}` : ''} CODE`;
            await sendTelegramBotMessage(
                `To connect this group, generate a one-time code under Settings &gt; Telegram Bot, then send <code>${escapeTelegramHtml(connectCommand)}</code> here.`,
                message.chat.id,
            );
            return;
        }
        const challengeHash = crypto.createHash('sha256').update(code).digest('hex');
        const now = new Date();
        const challenge = await telegramConnectChallengeCollection.findOne({
            challengeHash,
            status: 'pending',
            expiresAt: { $gt: now },
        });
        if (!challenge) {
            await sendTelegramBotMessage('That group code is invalid, expired, or already used. Generate a new code in the app settings.', message.chat.id);
            return;
        }
        const claimed = await telegramConnectChallengeCollection.updateOne(
            { challengeHash, status: 'pending', expiresAt: { $gt: now } },
            { $set: { status: 'connecting', chatId: String(message.chat.id), claimedAt: now } },
        );
        if (!claimed.modifiedCount) {
            await sendTelegramBotMessage('That group code has already been used or expired. Generate a new one in the app settings.', message.chat.id);
            return;
        }
        try {
            const group = await rememberTelegramGroup(message.chat, challenge.orgId, challenge.environment);
            if (!group) throw new Error('The group could not be saved to the attendance database.');
            await telegramConnectChallengeCollection.updateOne(
                { challengeHash, status: 'connecting', chatId: String(message.chat.id) },
                { $set: { status: 'used', connectedAt: new Date() } },
            );
            await sendTelegramBotMessage(
                `✅ Connected <b>${escapeTelegramHtml(group.title)}</b> for <b>${escapeTelegramHtml(challenge.orgName || 'the selected organisation')}</b> (${escapeTelegramHtml(challenge.environment)}). Return to app settings and refresh the group list.`,
                message.chat.id,
            );
        } catch (err) {
            await telegramConnectChallengeCollection.updateOne(
                { challengeHash, status: 'connecting', chatId: String(message.chat.id) },
                { $set: { status: 'pending' }, $unset: { chatId: '', claimedAt: '' } },
            ).catch(() => {});
            await sendTelegramBotMessage(`The group could not be connected: ${safeTelegramError(err)}`, message.chat.id);
        }
        return;
    }
    if (commandToken === 'groupid') {
        const connectCommand = `/connect${telegramBotUsername ? `@${telegramBotUsername}` : ''} CODE`;
        await sendTelegramBotMessage(
            `<b>${escapeTelegramHtml(message.chat.title || 'This Telegram group')}</b>\nGroup ID: <code>${escapeTelegramHtml(message.chat.id)}</code>\nTo connect it to an organisation, generate a code in app settings and send <code>${escapeTelegramHtml(connectCommand)}</code> here.`,
            message.chat.id,
        );
        return;
    }
    if (String(message.chat.id) !== String(telegramChatId)) return;

    if (text.startsWith('/')) {
        const parts = text.slice(1).split(/\s+/);
        const command = (parts.shift() || '').split('@')[0].toLowerCase();
        if (command === 'org') {
            try {
                const prompt = await buildTelegramOrganizationPrompt(message.chat.id);
                await sendTelegramBotMessage(prompt.text, message.chat.id, { reply_markup: prompt.reply_markup });
            } catch (err) {
                await logDiscordFailure('telegram-org-command', err);
                await sendTelegramBotMessage('Unable to load organizations right now.', message.chat.id);
            }
            return;
        }
        if (command === 'override') {
            const selectedOrg = await telegramOrgSelectionCollection.findOne({ chatId: String(message.chat.id) });
            const orgId = selectedOrg?.orgId || null;
            const section36 = await getSection36Settings(orgId, 'production');
            if (!getSection36FeatureStatus(section36, 'telegramOverrideRequests', true)) {
                await sendTelegramBotMessage('Telegram override requests are currently disabled for this organisation/environment.', message.chat.id);
                return;
            }
            await sendTelegramBotMessage('Usage: /override <student-name> <status> — for example: /override Juan Dela Cruz Present', message.chat.id);
            return;
        }
        if (command === 'logs' || command === 'overrides') {
            try {
                const response = await buildTelegramOverrideLogsResponse(message.chat.id);
                await sendTelegramBotMessage(response, message.chat.id);
            } catch (err) {
                await logDiscordFailure('telegram-override-logs-command', err);
                await sendTelegramBotMessage('Unable to load attendance logs right now.', message.chat.id);
            }
            return;
        }
    }

    const reply = await handleBotCommand(message.text, message.chat.title, 'telegram');
    if (reply) await sendTelegramBotMessage(reply, message.chat.id);
}

function telegramPollerLockBackend() {
    if (TELEGRAM_LOCK_USE_POSTGRES) return 'PostgreSQL advisory lock';
    if (DB_ENABLED) return 'MongoDB lease';
    return 'unavailable';
}

function isTelegramPollerLockHeld() {
    return Boolean(telegramPollerLockClient || telegramMongoPollerLockHeld);
}

function isTelegramPollerLockBackendReady() {
    return TELEGRAM_LOCK_USE_POSTGRES ? replitDbReady : dbReady;
}

async function renewMongoTelegramPollingLock() {
    if (!telegramMongoPollerLockHeld || !dbReady) return false;
    const now = new Date();
    const result = await telegramPollerLockCollection.updateOne(
        { _id: TELEGRAM_MONGO_LOCK_ID, owner: SERVER_INSTANCE_ID, expiresAt: { $gt: now } },
        { $set: { expiresAt: new Date(now.getTime() + TELEGRAM_MONGO_LOCK_LEASE_MS), renewedAt: now } },
    );
    return result.matchedCount === 1;
}

async function loseMongoTelegramPollingLock(reason) {
    if (!telegramMongoPollerLockHeld) return;
    telegramMongoPollerLockHeld = false;
    telegramPollingLastError = reason;
    console.error(`Telegram poller lost its MongoDB lease: ${reason}`);
    telegramPolling = false;
    telegramPollingAbortController?.abort();
    if (telegramMongoPollerLockRenewTimer) {
        clearInterval(telegramMongoPollerLockRenewTimer);
        telegramMongoPollerLockRenewTimer = null;
    }
    if (telegramPollingPromise) await telegramPollingPromise;
    telegramPollingPromise = null;
    await telegramPollerLockCollection.deleteOne({ _id: TELEGRAM_MONGO_LOCK_ID, owner: SERVER_INSTANCE_ID }).catch((err) => {
        console.error('Could not release lost Telegram MongoDB lease:', err.message);
    });
    scheduleTelegramPollerRetry();
}

function startMongoTelegramPollingLockRenewal() {
    if (telegramMongoPollerLockRenewTimer) clearInterval(telegramMongoPollerLockRenewTimer);
    telegramMongoPollerLockRenewTimer = setInterval(async () => {
        try {
            if (!(await renewMongoTelegramPollingLock())) {
                await loseMongoTelegramPollingLock('The lease expired or another instance acquired it.');
            }
        } catch (err) {
            await loseMongoTelegramPollingLock(safeTelegramError(err));
        }
    }, Math.floor(TELEGRAM_MONGO_LOCK_LEASE_MS / 3));
    telegramMongoPollerLockRenewTimer.unref?.();
}

async function acquireTelegramPollingLock() {
    if (TELEGRAM_LOCK_USE_POSTGRES) {
        if (!replitDbPool || !replitDbReady) {
            telegramPollingLastError = 'Telegram polling is waiting for the configured PostgreSQL advisory lock database.';
            console.warn(`⚠️ ${telegramPollingLastError}`);
            return false;
        }
        const client = await replitDbPool.connect();
        try {
            const result = await client.query('SELECT pg_try_advisory_lock(48273119) AS acquired');
            if (!result.rows[0]?.acquired) {
                client.release();
                telegramPollingLastError = '';
                console.warn('⏸️ Telegram polling is already active in another app instance; this instance will stay idle.');
                return false;
            }
            telegramPollerLockClient = client;
            return true;
        } catch (err) {
            client.release();
            throw err;
        }
    }

    if (!dbReady) {
        telegramPollingLastError = 'Telegram polling is waiting for MongoDB to connect before acquiring its singleton lease.';
        return false;
    }
    const now = new Date();
    try {
        const result = await telegramPollerLockCollection.updateOne(
            {
                _id: TELEGRAM_MONGO_LOCK_ID,
                $or: [
                    { owner: SERVER_INSTANCE_ID },
                    { expiresAt: { $lte: now } },
                    { expiresAt: { $exists: false } },
                ],
            },
            {
                $set: {
                    owner: SERVER_INSTANCE_ID,
                    expiresAt: new Date(now.getTime() + TELEGRAM_MONGO_LOCK_LEASE_MS),
                    renewedAt: now,
                },
                $setOnInsert: { createdAt: now },
            },
            { upsert: true },
        );
        if (result.matchedCount !== 1 && result.upsertedCount !== 1) {
            telegramPollingLastError = '';
            return false;
        }
        telegramMongoPollerLockHeld = true;
        telegramPollingLastError = '';
        startMongoTelegramPollingLockRenewal();
        return true;
    } catch (err) {
        if (err.code === 11000) {
            telegramPollingLastError = '';
            return false;
        }
        throw err;
    }
}

async function pollTelegramUpdates() {
    while (telegramPolling) {
        const abortController = new AbortController();
        telegramPollingAbortController = abortController;
        try {
            const updates = await telegramApi('getUpdates', {
                offset: telegramUpdateOffset,
                timeout: 25,
                allowed_updates: ['message', 'callback_query'],
            }, { signal: abortController.signal });
            telegramPollingLastError = '';
            for (const update of updates) {
                telegramUpdateOffset = update.update_id + 1;
                await handleTelegramUpdate(update);
            }
        } catch (err) {
            if (!telegramPolling) break;
            telegramPollingLastError = safeTelegramError(err);
            if (/409|conflict|terminated by other getUpdates/i.test(err.message || '')) {
                console.error('⚠️ Telegram polling conflict: another process is using this bot token. Retrying in 15 seconds.');
                await logDiscordFailure('telegram-polling-conflict', err);
                await new Promise((resolve) => setTimeout(resolve, 15000));
            } else {
                await logDiscordFailure('telegram-polling', err);
                await new Promise((resolve) => setTimeout(resolve, 3000));
            }
        } finally {
            if (telegramPollingAbortController === abortController) telegramPollingAbortController = null;
        }
    }
}

function scheduleTelegramPollerRetry() {
    if (telegramPollerRetryTimer || telegramPollingPaused) return;
    telegramPollerRetryTimer = setTimeout(async () => {
        telegramPollerRetryTimer = null;
        if (telegramPolling || telegramPollingPaused || !TELEGRAM_BOT_TOKEN) return;
        try {
            const acquired = await acquireTelegramPollingLock();
            if (acquired) {
                telegramPolling = true;
                telegramPollingLastError = '';
                if (!telegramPollingPromise) telegramPollingPromise = pollTelegramUpdates();
                return;
            }
        } catch (err) {
            telegramPollingLastError = safeTelegramError(err);
            console.warn('Telegram poller lock retry failed:', telegramPollingLastError);
        }
        scheduleTelegramPollerRetry();
    }, 15000);
    telegramPollerRetryTimer.unref?.();
}

async function stopTelegramPolling({ pause = true } = {}) {
    telegramPollingPaused = pause;
    telegramPolling = false;
    telegramPollingAbortController?.abort();
    if (telegramPollerRetryTimer) {
        clearTimeout(telegramPollerRetryTimer);
        telegramPollerRetryTimer = null;
    }
    if (telegramPollingPromise) await telegramPollingPromise;
    telegramPollingPromise = null;
    if (telegramMongoPollerLockRenewTimer) {
        clearInterval(telegramMongoPollerLockRenewTimer);
        telegramMongoPollerLockRenewTimer = null;
    }
    if (telegramPollerLockClient) {
        const client = telegramPollerLockClient;
        telegramPollerLockClient = null;
        try {
            await client.query('SELECT pg_advisory_unlock(48273119)');
        } finally {
            client.release();
        }
    }
    if (telegramMongoPollerLockHeld) {
        telegramMongoPollerLockHeld = false;
        await telegramPollerLockCollection.deleteOne({
            _id: TELEGRAM_MONGO_LOCK_ID,
            owner: SERVER_INSTANCE_ID,
        });
    }
}

function ensureTelegramBot() {
    if (telegramBotReadyPromise) return telegramBotReadyPromise;
    if (!TELEGRAM_BOT_TOKEN) {
        console.warn('Telegram bot notifications are disabled until TELEGRAM_BOT_TOKEN is configured.');
        telegramBotReadyPromise = Promise.resolve(false);
        return telegramBotReadyPromise;
    }
    telegramBotReadyPromise = telegramApi('getMe')
        .then(async (bot) => {
            telegramBotUsername = bot.username || '';
            telegramBotId = bot.id || null;
            if (telegramPollingPaused) return true;
            let acquired = false;
            try {
                acquired = await acquireTelegramPollingLock();
            } catch (err) {
                telegramPollingLastError = safeTelegramError(err);
                console.warn('Telegram is connected, but this instance could not acquire the polling lock:', telegramPollingLastError);
                scheduleTelegramPollerRetry();
                return true;
            }
            if (!acquired) {
                scheduleTelegramPollerRetry();
                return true;
            }
            telegramPolling = true;
            if (!telegramPollingPromise) telegramPollingPromise = pollTelegramUpdates();
            telegramApi('setMyCommands', {
                commands: [
                    { command: 'start', description: 'Connect this group and show help' },
                    { command: 'connect', description: 'Connect this group for override approvals' },
                    { command: 'groupid', description: 'Show this group ID and setup steps' },
                    { command: 'help', description: 'Show attendance bot commands' },
                    { command: 'today', description: 'Show today’s attendance counts' },
                    { command: 'summary', description: 'Show today’s attendance counts' },
                    { command: 'student', description: 'Look up a student by ID or name' },
                    { command: 'status', description: 'Look up a student by ID or name' },
                    { command: 'absent', description: 'List students marked X in the sheets today' },
                    { command: 'org', description: 'Select the organization for Telegram logs' },
                    { command: 'logs', description: 'Show recent override logs for the selected organization' },
                    { command: 'overrides', description: 'Show recent override logs for the selected organization' },
                ],
            }).catch((err) => logDiscordFailure('telegram-command-menu', err));
            console.log(`✅ Telegram bot connected${telegramBotUsername ? ` as @${telegramBotUsername}` : ''}${telegramChatId ? `; target chat ${telegramChatId}` : '; waiting for a group message to discover the target'}.`);
            return true;
        })
        .catch(async (err) => {
            telegramPollingLastError = safeTelegramError(err);
            await logDiscordFailure('telegram-login', err);
            return false;
        });
    return telegramBotReadyPromise;
}

async function sendTelegramEvent({ title, mark, studentName, studentId, scanTime, attendanceStatus, extraFields = [], fileBuffer = null, fileName = null, fileNote = null }) {
    const fields = [
        { name: 'Student', value: studentName || 'Unknown' },
        { name: 'LRN / ID', value: studentId || 'Unknown' },
        { name: 'Time', value: scanTime || 'Unknown' },
        { name: 'Status', value: attendanceStatus || 'Unknown' },
        ...extraFields,
    ];
    const text = `<b>${escapeTelegramHtml(title || 'Attendance Update')}</b>\n${telegramFields(fields)}${fileNote ? `\n<b>Attachment:</b> ${escapeTelegramHtml(fileNote)}` : ''}`;
    await sendTelegramBotMessage(text);
    if (fileBuffer) await sendTelegramBotDocument({ fileBuffer, fileName, caption: title || 'Attendance attachment' });
}

async function sendTelegramAttendanceSummary(spreadsheetId, orgName) {
    try {
        const summary = await computeAttendanceSummary(spreadsheetId);
        await sendTelegramBotMessage([
            '<b>📊 Current Attendance Summary</b>',
            orgName ? `<b>Organization:</b> ${escapeTelegramHtml(orgName)}` : '',
            `Present: ${summary.present}`,
            `Late: ${summary.late}`,
            `Excused: ${summary.excused}`,
            `Absent: ${summary.absent}`,
            `Unmarked: ${summary.unmarked}`,
            `Total: ${summary.total}`,
            `Attendance rate: ${summary.percentage}%`,
        ].filter(Boolean).join('\n'));
    } catch (err) {
        await logDiscordFailure('telegram-attendance-summary', err);
    }
}

function stripTelegramFormatting(value) {
    return String(value || '')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}
// Computes a live attendance summary scoped to a single organization's
// spreadsheet, used for the "current attendance summary" embed sent after
// every attendance event.
async function computeAttendanceSummary(spreadsheetId) {
    const reconciled = await reconcileAttendanceForOrg(spreadsheetId || PRIMARY_SPREADSHEET_ID);
    if (!reconciled.sheetAvailable) throw new Error('Google Sheets is unavailable; attendance summary was not generated.');
    const counts = { '/': 0, L: 0, E: 0, X: 0 };
    for (const { mark } of reconciled.marks.values()) {
        if (Object.prototype.hasOwnProperty.call(counts, mark)) counts[mark]++;
    }
    const total = reconciled.students.length;
    const markedTotal = counts['/'] + counts.L + counts.E + counts.X;
    const unmarked = Math.max(0, total - markedTotal);
    // Present statistic includes Late records; Late itself is still reported separately.
    const presentStat = counts['/'] + counts.L;
    const percentage = total > 0 ? (((presentStat + counts.E) / total) * 100).toFixed(1) : '0.0';
    return { present: presentStat, late: counts.L, excused: counts.E, absent: counts.X, unmarked, total, percentage };
}

async function getAttendanceNotificationSettings(orgId, environment) {
    if (!orgId) return {
        attendance: deepCloneSettings(DEFAULT_SETTINGS.attendance),
        notifications: deepCloneSettings(DEFAULT_SETTINGS.notifications),
    };
    const settings = await getOrganizationSettings(orgId, environment || 'production');
    return {
        attendance: settings.attendance || deepCloneSettings(DEFAULT_SETTINGS.attendance),
        notifications: settings.notifications || deepCloneSettings(DEFAULT_SETTINGS.notifications),
    };
}

function isAttendanceNotificationEnabled(settings, mark) {
    if (settings.attendance === false) return false;
    if (mark === 'L' && settings.late === false) return false;
    if (mark === 'X' && settings.absent === false) return false;
    if (mark === 'E' && settings.excused === false) return false;
    return true;
}

async function sendAttendanceSummaryEmbed(spreadsheetId, orgName, orgId = null, environment = 'production', notificationSettings = null) {
    try {
        const deliverySettings = notificationSettings || await getAttendanceNotificationSettings(orgId, environment);
        const notifications = deliverySettings.notifications;
        if (deliverySettings.attendance.notificationTiming !== 'immediate') return;
        const shouldSendDiscord = notifications.discord !== false && notifications.attendance !== false;
        const shouldSendTelegram = notifications.telegram !== false && notifications.attendance !== false;
        if (!shouldSendDiscord && !shouldSendTelegram) return;
        const s = await computeAttendanceSummary(spreadsheetId);
        if (shouldSendDiscord) {
            const embed = {
                title: '📊 Current Attendance Summary',
                color: DEFAULT_EMBED_COLOR,
                fields: [
                    { name: 'Present', value: String(s.present), inline: true },
                    { name: 'Late', value: String(s.late), inline: true },
                    { name: 'Excused', value: String(s.excused), inline: true },
                    { name: 'Absent', value: String(s.absent), inline: true },
                    { name: 'Unmarked', value: String(s.unmarked), inline: true },
                    { name: 'Total', value: String(s.total), inline: true },
                    { name: 'Attendance Rate', value: `${s.percentage}%`, inline: false },
                    ...(orgName ? [{ name: 'Organization', value: orgName, inline: false }] : []),
                ],
                timestamp: new Date().toISOString(),
            };
            const sent = await sendDiscordBotMessage({
                context: 'attendance-summary',
                embed,
            });
            if (!sent) await sendDiscordWebhookFallback({
                embed,
                orgId,
                environment,
                notificationType: 'summary',
                context: 'attendance-summary',
            });
        }
        if (shouldSendTelegram) await sendTelegramAttendanceSummary(spreadsheetId, orgName);
    } catch (err) {
        await logDiscordFailure('attendance-summary (compute)', err);
    }
}

// Builds one latest-status report per student. It intentionally reads the
// current attendance history rather than the scan log, so an Absent → Late
// override replaces the old status and never appears twice in this report.
async function sendDailyAttendanceSummary({ spreadsheetId, orgName, orgId = null, environment = 'production' } = {}) {
    try {
        const deliverySettings = await getAttendanceNotificationSettings(orgId, environment);
        const notifications = deliverySettings.notifications;
        if (deliverySettings.attendance.notificationTiming === 'disabled'
            || (notifications.dailySummaries !== true
                && notifications.automaticReports !== true
                && deliverySettings.attendance.notificationTiming !== 'daily')) return;
        const shouldSendDiscord = notifications.discord !== false && notifications.attendance !== false;
        const shouldSendTelegram = notifications.telegram !== false && notifications.attendance !== false;
        if (!shouldSendDiscord && !shouldSendTelegram) return;
        const reconciled = await reconcileAttendanceForOrg(spreadsheetId || PRIMARY_SPREADSHEET_ID, orgId);
        if (!reconciled.sheetAvailable) throw new Error('Google Sheets is unavailable; daily attendance summary was not generated.');
        const rosterMap = new Map(reconciled.students.map((student) => [student.studentName.toLowerCase(), student]));
        const today = getTodayDateString();
        const records = await attendanceCollection.find({
            spreadsheetId: attendanceScope(spreadsheetId),
            'attendanceHistory.date': today,
        }).toArray();
        const latestById = new Map();
        for (const rec of records) {
            const entry = (rec.attendanceHistory || []).find((e) => e.date === today);
            if (!entry || !['L', 'X', 'E'].includes(entry.mark)) continue;
            const roster = rosterMap.get(String(rec.studentId || '').toLowerCase());
            if (!roster) continue;
            latestById.set(String(rec.studentId).toLowerCase(), {
                name: rec.name || roster.studentName,
                studentId: rec.studentId,
                section: roster.section || roster.sheetName || '—',
                mark: entry.mark,
                method: entry.method || (entry.mark === 'X' ? 'Automatic System Override' : '—'),
                time: entry.timeIn || (entry.updatedAt ? new Date(entry.updatedAt).toLocaleTimeString('en-US', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' }) : '—'),
            });
        }
        // StudentProfile section is optional and is more specific than the
        // roster sheet name when admins have entered it.
        if (StudentProfileModel && orgId) {
            const profiles = await StudentProfileModel.find({ orgId }).lean().catch(() => []);
            const sectionById = new Map(profiles.map((p) => [String(p.studentId).toLowerCase(), p.section]));
            for (const row of latestById.values()) {
                if (sectionById.get(String(row.studentId).toLowerCase())) row.section = sectionById.get(String(row.studentId).toLowerCase());
            }
        }
        const groups = { L: [], X: [], E: [] };
        for (const row of latestById.values()) groups[row.mark].push(row);
        if (notifications.late === false) groups.L.length = 0;
        if (notifications.absent === false) groups.X.length = 0;
        if (notifications.excused === false) groups.E.length = 0;
        const formatRows = (rows, namesOnly = false) => rows.length
            ? rows.sort((a, b) => a.name.localeCompare(b.name)).map((r) => namesOnly
                ? `**${r.name}**`
                : `**${r.name}**\nID/LRN: ${r.studentId} · Section: ${r.section}\nStatus: ${MARK_LABELS[r.mark]} · Method: ${r.method} · Time: ${r.time}`
            ).join('\n\n')
            : 'None';
        const splitField = (label, rows) => {
            const text = formatRows(rows, label.startsWith('Late'));
            const chunks = [];
            for (let i = 0; i < text.length; i += 1000) chunks.push(text.slice(i, i + 1000));
            return (chunks.length ? chunks : ['None']).map((value, i) => ({
                name: chunks.length > 1 ? `${label} — ${i + 1}/${chunks.length}` : label,
                value,
                inline: false,
            }));
        };
        const fields = [
            ...splitField('Late (L)', groups.L),
            ...splitField('Absent (X)', groups.X),
            ...splitField('Excused (E)', groups.E),
        ];
        if (shouldSendDiscord) {
            const embed = {
                title: `📋 Daily Attendance Summary — ${today}`,
                description: 'Latest final attendance status as of this report. Each student appears once.',
                color: 0x6366f1,
                fields,
                ...(orgName ? { footer: { text: `Organization: ${orgName}` } } : {}),
                timestamp: new Date().toISOString(),
            };
            const sent = await sendDiscordBotMessage({
                context: 'daily-attendance-summary',
                embed,
            });
            if (!sent) await sendDiscordWebhookFallback({
                embed,
                orgId,
                environment,
                notificationType: 'dailySummary',
                context: 'daily-attendance-summary',
            });
        }
        if (shouldSendTelegram) {
            await sendTelegramBotMessage([
                `<b>📋 Daily Attendance Summary — ${escapeTelegramHtml(today)}</b>`,
                orgName ? `<b>Organization:</b> ${escapeTelegramHtml(orgName)}` : '',
                'Latest final attendance status as of this report. Each student appears once.',
                ...fields.map((field) => `\n<b>${escapeTelegramHtml(field.name)}:</b>\n${escapeTelegramHtml(field.value)}`),
            ].filter(Boolean).join('\n'));
        }
    } catch (err) {
        await logDiscordFailure('daily-attendance-summary (compute)', err);
    }
}

// Debounced and fire-and-forget so an attendance write never waits on Discord.
// A later override/late scan refreshes the report with the current final status.
function queueDailyAttendanceSummary({ spreadsheetId, orgName, orgId = null, environment = 'production' } = {}) {
    const key = spreadsheetId || orgId || 'default';
    const previous = dailySummaryTimers.get(key);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(async () => {
        dailySummaryTimers.delete(key);
        try {
            const deliverySettings = await getAttendanceNotificationSettings(orgId, environment);
            if (deliverySettings.attendance.notificationTiming === 'daily'
                || (deliverySettings.notifications.dailySummaries !== true
                    && deliverySettings.notifications.automaticReports !== true)) return;
            await sendDailyAttendanceSummary({ spreadsheetId, orgName, orgId, environment });
        } catch (err) {
            await logDiscordFailure('daily-attendance-summary (settings)', err);
        }
    }, 1500);
    dailySummaryTimers.set(key, timer);
}

// Fire-and-forget: sends the main event embed, then a follow-up "current
// attendance summary" embed. Accepts an optional file attachment (used for
// excused-absence supporting documents).
async function sendDiscordEvent({
    title = 'Attendance Update', mark, studentName, studentId, scanTime, attendanceStatus,
    extraFields = [], spreadsheetId = null, orgName = null,
    orgId = null, environment = 'production',
    fileBuffer = null, fileName = null, fileNote = null,
}) {
    const color = STATUS_COLORS[mark] !== undefined ? STATUS_COLORS[mark] : DEFAULT_EMBED_COLOR;
    const fields = [
        { name: 'Student Name', value: studentName || 'Unknown', inline: true },
        { name: 'LRN / ID', value: studentId || 'Unknown', inline: true },
        { name: 'Scan Time', value: scanTime || 'Unknown', inline: false },
        { name: 'Attendance Status', value: attendanceStatus || 'Unknown', inline: true },
        ...extraFields,
    ];
    if (fileNote) fields.push({ name: 'Attachment', value: fileNote, inline: false });
    const deliverySettings = await getAttendanceNotificationSettings(orgId, environment);
    const notifications = deliverySettings.notifications;
    if (deliverySettings.attendance.notificationTiming === 'immediate'
        && isAttendanceNotificationEnabled(notifications, mark)) {
        if (notifications.discord !== false) {
            const embed = { title, color, fields, timestamp: new Date().toISOString() };
            const sent = await sendDiscordBotMessage({
                context: 'attendance-event',
                fileBuffer,
                fileName,
                embed,
            });
            if (!sent) {
                const notificationType = mark === 'L' ? 'late' : mark === 'X' ? 'absent' : mark === 'E' ? 'excused' : 'attendance';
                await sendDiscordWebhookFallback({
                    embed,
                    fileBuffer,
                    fileName,
                    orgId,
                    environment,
                    notificationType,
                    context: 'attendance-event',
                });
            }
        }
        if (notifications.telegram !== false) {
            await sendTelegramEvent({ title, mark, studentName, studentId, scanTime, attendanceStatus, extraFields, fileBuffer, fileName, fileNote });
        }
    }
    await sendAttendanceSummaryEmbed(spreadsheetId, orgName, orgId, environment, deliverySettings);
}

// Fire-and-forget wrapper keeps attendance writes independent of Discord rate
// limits or temporary bot/channel outages.
async function sendDiscordNotification({ studentName, studentId, scanTime, attendanceStatus, mark, spreadsheetId, orgName, orgId, environment, extraFields, fileBuffer, fileName, fileNote, title }) {
    return sendDiscordEvent({ title, mark, studentName, studentId, scanTime, attendanceStatus, extraFields, spreadsheetId, orgName, orgId, environment, fileBuffer, fileName, fileNote })
        .catch((err) => logDiscordFailure('attendance-notification-settings', err));
}

function columnNumberToLetter(number) {
    let letter = '';
    let num = number;
    while (num > 0) {
        const remainder = (num - 1) % 26;
        letter = String.fromCharCode(65 + remainder) + letter;
        num = Math.floor((num - 1) / 26);
    }
    return letter;
}

const CLASS_DELIVERY_STATUSES = new Set(['Class Delivered', 'No Class', 'Pending']);
const ATTENDANCE_SUMMARY_MARKS = ['/', 'L', 'X', 'E'];

function isValidISODate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

async function syncStudentAttendanceSummaryToSheet(studentId, spreadsheetId, environment = 'production') {
    if (!googleCredentials && !googleCredentialsFile) return;
    const roster = rosterCache[spreadsheetId]?.data;
    const sheetEntry = roster && [...roster.values()].find((entry) => entry.studentId === studentId || entry.studentName === studentId);
    if (!sheetEntry) return;
    const record = await findAttendanceRecord(studentId, spreadsheetId, environment);
    const month = getTodayDateString().slice(0, 7);
    const totals = Object.fromEntries(ATTENDANCE_SUMMARY_MARKS.map((mark) => [mark, 0]));
    for (const entry of record?.attendanceHistory || []) {
        if (String(entry.date || '').startsWith(`${month}-`) && Object.hasOwn(totals, entry.mark)) {
            totals[entry.mark]++;
        }
    }
    await sheetsService.spreadsheets.values.update({
        spreadsheetId,
        range: `${sheetEntry.sheetName}!AH${sheetEntry.rowNumber}:AK${sheetEntry.rowNumber}`,
        valueInputOption: 'RAW',
        resource: { values: [[totals['/'], totals.L, totals.X, totals.E]] },
    });
}

async function syncClassDeliveryMonthToSheets(spreadsheetId, environment, month) {
    if (!googleCredentials && !googleCredentialsFile) {
        throw new Error('Google Sheets credentials are not configured. Add GOOGLE_CREDENTIALS_JSON in Render.');
    }
    const [year, monthNumber] = month.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    const firstDate = `${month}-01`;
    const nextMonth = monthNumber === 12
        ? `${year + 1}-01-01`
        : `${year}-${String(monthNumber + 1).padStart(2, '0')}-01`;
    const records = await classDeliveryCollection.find({
        spreadsheetId,
        environment,
        date: { $gte: firstDate, $lt: nextMonth },
    }).toArray();
    const statuses = Array(daysInMonth).fill('Pending');
    for (const record of records) {
        const day = Number(String(record.date).slice(-2));
        if (day >= 1 && day <= daysInMonth && CLASS_DELIVERY_STATUSES.has(record.status)) {
            statuses[day - 1] = record.status;
        }
    }
    const values = [Array.from({ length: 31 }, (_, index) => statuses[index] || '')];
    const target = getTargetForSpreadsheet(spreadsheetId);
    if (!target || target.spreadsheetId !== spreadsheetId) {
        throw new Error('No spreadsheet is configured for this organization.');
    }
    await Promise.all(target.sheets.map((sheet) => sheetsService.spreadsheets.values.update({
        spreadsheetId,
        range: `${sheet.name}!C5:AG5`,
        valueInputOption: 'RAW',
        resource: { values },
    })));
}

function authenticateRequest(req, res, next, allowScanner) {
    const authHeader = req.headers.authorization || '';
    const token = String(authHeader).trim().match(/^Bearer\s+([^\s]+)$/i)?.[1];
    if (!token) {
        return res.status(401).json({ status: 'error', message: 'Unauthorized' });
    }

    try {
        const payload = jwt.verify(token, JWT_SECRET, { algorithms: [JWT_ALGORITHM] });
        if (payload.tokenType === 'scanner' && !allowScanner) {
            return res.status(403).json({ status: 'error', message: 'A public scanner session cannot access administrator functions.' });
        }
        req.admin = payload;
        const requestedOrgId = String(req.headers['x-org-id'] || '').trim();
        const organisationSelectionExempt = req.path === '/api/organizations' || req.path === '/api/auth/status';
        if (payload.organisationIds && !payload.organisationIds.includes('*') && !requestedOrgId && !organisationSelectionExempt) {
            return res.status(400).json({ status: 'error', message: 'An organisation must be selected.' });
        }
        if (requestedOrgId && payload.organisationIds && !payload.organisationIds.includes('*') && !payload.organisationIds.includes(requestedOrgId)) {
            return res.status(403).json({ status: 'error', message: 'Administrator is not assigned to this organisation.' });
        }
        const requestedEnvironment = String(req.headers['x-environment'] || 'production').trim().toLowerCase();
        if (!ENVIRONMENTS.includes(requestedEnvironment)) {
            return res.status(400).json({ status: 'error', message: 'Invalid environment.' });
        }
        if (payload.environmentAccess && !payload.environmentAccess.includes('*') && !payload.environmentAccess.includes(requestedEnvironment)) {
            return res.status(403).json({ status: 'error', message: 'Administrator is not assigned to this environment.' });
        }
        return next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ status: 'error', message: 'Session expired. Please log in again.' });
        }
        if (err.name === 'JsonWebTokenError') {
            console.warn(`JWT verification failed: ${err.message}. Ensure SESSION_SECRET/JWT_SECRET is identical across all Render instances and restart.`);
            return res.status(401).json({ status: 'error', message: 'Invalid session. Please log in again.' });
        }
        return res.status(401).json({ status: 'error', message: 'Invalid token' });
    }
}

function requireAuth(req, res, next) {
    return authenticateRequest(req, res, next, false);
}

function requireScannerOrAdminAuth(req, res, next) {
    return authenticateRequest(req, res, next, true);
}

function hasPermission(req, permission) {
        return req.admin && (req.admin.role === 'Owner / Super Admin' || req.admin.permissions?.includes('*') || req.admin.permissions?.includes(permission));
    }

function requirePermission(permission) {
        return (req, res, next) => hasPermission(req, permission)
            ? next()
            : res.status(403).json({ status: 'error', message: `Missing permission: ${permission}` });
    }

function activeEnvironment(req) {
        const value = String(req.headers['x-environment'] || 'production').toLowerCase();
        return ENVIRONMENTS.includes(value) ? value : 'production';
    }

function resolveLogLevel(details = {}) {
    const explicitLevel = String(details.level || '').trim().toUpperCase();
    if (['ERROR', 'WARN', 'INFO', 'DEBUG', 'VERBOSE'].includes(explicitLevel)) return explicitLevel;
    const text = String(details.result || details.action || details.error || '').trim().toLowerCase();
    if (!text) return 'INFO';
    if (/(error|failed|denied|exception|invalid|unauthorized|timeout|rejected)/i.test(text)) return 'ERROR';
    if (/(warn|warning|retry|restart|reconnect|retrying|degraded|limited)/i.test(text)) return 'WARN';
    if (/(debug|trace|verbose)/i.test(text)) return 'DEBUG';
    return 'INFO';
}

async function writeActivityLog(req, details) {
        if (!ActivityLogModel) return;
        try {
            const base = { orgId: details.orgId || getActiveOrgContext(req)?.orgId || null, environment: details.environment || activeEnvironment(req), administrator: req.admin?.username || 'system', source: details.source || 'web', level: resolveLogLevel(details) };
            await ActivityLogModel.create({ ...base, ...details, level: details.level ? String(details.level).toUpperCase() : base.level });
        } catch (err) {
            console.error('Activity log write failed:', err.message);
        }
    }

function maskSecret(value) {
        const text = String(value || '');
        return text ? `••••${text.slice(-4)}` : '';
    }

function escapeRegExp(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function publicSettings(settings) {
        const result = JSON.parse(JSON.stringify(settings || {}));
        for (const key of ['discordBot', 'telegramBot', 'discordWebhook']) {
            if (result[key]) {
                if (Object.prototype.hasOwnProperty.call(result[key], 'token')) result[key].token = maskSecret(result[key].token);
                if (Object.prototype.hasOwnProperty.call(result[key], 'url')) result[key].url = maskSecret(result[key].url);
            }
        }
        return result;
    }

async function loadRosterIntoCache(spreadsheetId = null) {
    const cacheKey = spreadsheetId || 'ALL';
    const now = Date.now();
    const existing = rosterCache[cacheKey];
    if (existing && (now - existing.loadedAt) < ROSTER_TTL_MS) return;
    if (!googleCredentials && !googleCredentialsFile) {
        throw new Error('Google Sheets credentials are not configured. Add the service-account JSON as GOOGLE_CREDENTIALS_JSON in Render, then redeploy.');
    }
    const map = new Map();
    const targets = spreadsheetId ? getSpreadsheetTargets().filter(t => t.spreadsheetId === spreadsheetId) : getSpreadsheetTargets();
    for (const target of targets) {
        for (const sheet of target.sheets) {
            const range = `${sheet.name}!B${ROW_START}:B${ROW_END}`;
            const response = await sheetsService.spreadsheets.values.get({ spreadsheetId: target.spreadsheetId, range });
            const rows = response.data.values || [];
            for (let i = 0; i < rows.length; i++) {
                const rowName = (rows[i][0] || '').toString().trim();
                if (rowName && !map.has(rowName.toLowerCase())) {
                    map.set(rowName.toLowerCase(), {
                        sheetName: sheet.name,
                        spreadsheetId: target.spreadsheetId,
                        rowNumber: ROW_START + i,
                        studentName: rowName,
                    });
                }
            }
        }
    }
    rosterCache[cacheKey] = { data: map, loadedAt: now };
    console.log(`✅ Roster cache loaded: ${map.size} students for ${spreadsheetId || 'ALL'} spreadsheet(s)`);
}

function invalidateRosterCache(spreadsheetId = null) {
    if (spreadsheetId) {
        delete rosterCache[spreadsheetId];
    } else {
        rosterCache = {};
    }
}

function normalizeStudentLookup(value) {
    return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function getStudentLastName(studentName) {
    const normalized = normalizeStudentLookup(studentName);
    if (!normalized) return '';
    const commaIndex = normalized.indexOf(',');
    if (commaIndex !== -1) return normalized.slice(0, commaIndex).trim();
    const words = normalized.split(' ');
    return words[words.length - 1];
}

// Fuzzy name matching: tolerates spelling mistakes, missing/extra letters, and
// one wrong word in multi-word names (e.g. "Kheann Joy" -> "Rheann Joy").
// Never used to create students — only to resolve an existing roster entry.
function fuzzyMatchCandidates(inputName, rosterMap) {
    const input = normalizeStudentLookup(inputName);
    if (!input) return [];
    const maxDistance = Math.max(1, Math.round(input.length * 0.25));
    const candidates = [];
    for (const [key, entry] of rosterMap.entries()) {
        if (key === input) continue; // exact matches are handled separately
        let dist = levenshteinDistance(input, key);
        // Also try word-level comparison so a single mistyped word in a
        // multi-word name (e.g. "Jon Michael Santos" vs "John Michael Santos")
        // doesn't get penalized by the full-string distance of longer names.
        const inputWords = input.split(/\s+/);
        const keyWords = key.split(/\s+/);
        if (inputWords.length === keyWords.length && inputWords.length > 1) {
            let wordDist = 0;
            let wrongWords = 0;
            for (let i = 0; i < inputWords.length; i++) {
                const d = levenshteinDistance(inputWords[i], keyWords[i]);
                wordDist += d;
                if (d > 0) wrongWords++;
            }
            // Only tolerate mistakes confined to a single word.
            if (wrongWords <= 1) dist = Math.min(dist, wordDist);
        }
        if (dist <= maxDistance) candidates.push({ entry, distance: dist });
    }
    candidates.sort((a, b) => a.distance - b.distance);
    return candidates;
}

// Resolves a scanned/typed name to a roster entry. Tries an exact match first;
// falls back to fuzzy matching when nothing matches exactly. Returns either a
// single resolved entry (optionally flagged `fuzzyMatched`) or, when several
// close candidates exist, `{ ambiguous: true, candidates }` so the caller can
// require administrator confirmation instead of guessing.
async function findStudentInSheets(studentId, spreadsheetId = null) {
    await loadRosterIntoCache(spreadsheetId);
    const cacheKey = spreadsheetId || 'ALL';
    const rosterMap = (rosterCache[cacheKey] && rosterCache[cacheKey].data) || new Map();
    const normalizedInput = normalizeStudentLookup(studentId);
    const exact = rosterMap.get(normalizedInput);
    if (exact) return { ...exact, studentId: exact.studentName };

    // Telegram users commonly search with only a surname, such as
    // "/student lorzano". Resolve that directly and case-insensitively
    // before falling back to full-name fuzzy matching.
    if (!normalizedInput.includes(' ')) {
        const lastNameMatches = [...rosterMap.values()].filter((entry) =>
            getStudentLastName(entry.studentName) === normalizedInput
        );
        if (lastNameMatches.length === 1) {
            const match = lastNameMatches[0];
            return { ...match, studentId: match.studentName, lastNameMatched: true, matchedFrom: studentId };
        }
        if (lastNameMatches.length > 1) {
            return {
                ambiguous: true,
                candidates: lastNameMatches.slice(0, 5).map((entry) => ({
                    studentName: entry.studentName,
                    sheetName: entry.sheetName,
                    distance: 0,
                })),
            };
        }
    }

    const candidates = fuzzyMatchCandidates(normalizedInput, rosterMap);
    if (candidates.length === 0) return null;

    // A single, clearly-best candidate (no other candidate tied at the same
    // distance) is auto-resolved; anything else requires admin confirmation.
    const bestDistance = candidates[0].distance;
    const tiedBest = candidates.filter((c) => c.distance === bestDistance);
    if (tiedBest.length === 1) {
        console.log(`[FUZZY-MATCH] "${studentId}" matched to "${tiedBest[0].entry.studentName}" (distance ${bestDistance})`);
        return { ...tiedBest[0].entry, studentId: tiedBest[0].entry.studentName, fuzzyMatched: true, matchedFrom: studentId };
    }
    console.log(`[FUZZY-MATCH] "${studentId}" is ambiguous between: ${tiedBest.map((c) => c.entry.studentName).join(', ')}`);
    return {
        ambiguous: true,
        candidates: tiedBest.slice(0, 5).map((c) => ({ studentName: c.entry.studentName, sheetName: c.entry.sheetName, distance: c.distance })),
    };
}

async function getOrCreateDateColumn(sheetName, dateLabel, spreadsheetId = PRIMARY_SPREADSHEET_ID) {
    const cacheKey = `${spreadsheetId}:${sheetName}:${dateLabel}`;
    if (dateColCache.has(cacheKey)) return dateColCache.get(cacheKey);

    const startLetter = columnNumberToLetter(ATTENDANCE_START_COLUMN);
    const endLetter = columnNumberToLetter(ATTENDANCE_END_COLUMN);
    const range = `${sheetName}!${startLetter}${DATE_HEADER_ROW}:${endLetter}${DATE_HEADER_ROW}`;
    const response = await sheetsService.spreadsheets.values.get({
        spreadsheetId,
        range,
    });
    const header = response.data.values?.[0] || [];

    console.log(`[DATE-COL] Sheet="${sheetName}" spreadsheet="${spreadsheetId}" looking for="${dateLabel}" (normalized="${normalizeDateLabel(dateLabel)}")`);
    console.log(`[DATE-COL] Header row (${header.length} cells):`, JSON.stringify(header.slice(0, 35)));

    let colIndex;
    const normalizedTarget = normalizeDateLabel(dateLabel);
    const existingIndex = header.findIndex((cell) => {
        const raw = (cell || '').toString().trim();
        return raw === dateLabel || normalizeDateLabel(raw) === normalizedTarget;
    });
    if (existingIndex !== -1) {
        colIndex = ATTENDANCE_START_COLUMN + existingIndex;
        console.log(`[DATE-COL] ✅ FOUND at header[${existingIndex}] → column ${colIndex} (${columnNumberToLetter(colIndex)})`);
    } else {
        const emptyIndex = header.findIndex((cell) => !cell || String(cell).trim() === '');
        if (emptyIndex === -1) throw new Error('Attendance date header row is full.');
        colIndex = ATTENDANCE_START_COLUMN + emptyIndex;
        const writeColumn = columnNumberToLetter(colIndex);
        console.log(`[DATE-COL] ⚠️ NOT FOUND — writing new header "${dateLabel}" at header[${emptyIndex}] → column ${colIndex} (${writeColumn})`);
        await sheetsService.spreadsheets.values.update({
            spreadsheetId,
            range: `${sheetName}!${writeColumn}${DATE_HEADER_ROW}`,
            valueInputOption: 'USER_ENTERED',
            resource: { values: [[dateLabel]] },
        });
    }

    dateColCache.set(cacheKey, colIndex);
    return colIndex;
}

async function markAttendanceCell(sheetName, rowNumber, dateLabel, mark, spreadsheetId = null) {
    const targets = spreadsheetId
        ? getSpreadsheetTargets().filter((target) => target.spreadsheetId === spreadsheetId)
        : getSpreadsheetTargets().filter((target) => target.sheets.some((sheet) => sheet.name === sheetName));

    await Promise.all(targets.map(async (target) => {
        const columnIndex = await getOrCreateDateColumn(sheetName, dateLabel, target.spreadsheetId);
        const columnLetter = columnNumberToLetter(columnIndex);
        await sheetsService.spreadsheets.values.update({
            spreadsheetId: target.spreadsheetId,
            range: `${sheetName}!${columnLetter}${rowNumber}`,
            valueInputOption: 'USER_ENTERED',
            resource: { values: [[mark]] },
        });
    }));
}

async function clearAttendanceCell(sheetName, rowNumber, dateLabel, spreadsheetId = null) {
    const targets = spreadsheetId
        ? getSpreadsheetTargets().filter((target) => target.spreadsheetId === spreadsheetId)
        : getSpreadsheetTargets().filter((target) => target.sheets.some((sheet) => sheet.name === sheetName));

    await Promise.all(targets.map(async (target) => {
        const columnIndex = await getOrCreateDateColumn(sheetName, dateLabel, target.spreadsheetId);
        const columnLetter = columnNumberToLetter(columnIndex);
        await sheetsService.spreadsheets.values.clear({
            spreadsheetId: target.spreadsheetId,
            range: `${sheetName}!${columnLetter}${rowNumber}`,
        });
    }));
}

async function getAttendanceCell(sheetName, rowNumber, dateLabel, spreadsheetId = null) {
    const targets = spreadsheetId
        ? getSpreadsheetTargets().filter((target) => target.spreadsheetId === spreadsheetId)
        : getSpreadsheetTargets().filter((target) => target.sheets.some((sheet) => sheet.name === sheetName));

    for (const target of targets) {
        const columnIndex = await getOrCreateDateColumn(sheetName, dateLabel, target.spreadsheetId);
        const columnLetter = columnNumberToLetter(columnIndex);
        const response = await sheetsService.spreadsheets.values.get({
            spreadsheetId: target.spreadsheetId,
            range: `${sheetName}!${columnLetter}${rowNumber}`,
        });
        const mark = String(response.data.values?.[0]?.[0] || '').trim().toUpperCase();
        if (mark) return mark;
    }
    return null;
}

function attendanceScope(spreadsheetId) {
    return spreadsheetId || PRIMARY_SPREADSHEET_ID;
}

function attendanceFilter(studentId, spreadsheetId, environment = 'production') {
    return {
        studentId,
        spreadsheetId: attendanceScope(spreadsheetId),
        environment,
    };
}

async function findAttendanceRecord(studentId, spreadsheetId, environment = 'production') {
    return attendanceCollection.findOne(attendanceFilter(studentId, spreadsheetId, environment));
}

// MongoDB is the durable attendance record. Replacing the date entry before
// adding the new one prevents duplicate history rows while keeping every
// status change auditable in the scan/override logs.
async function recordAttendanceInSystem({
    studentId,
    studentName,
    spreadsheetId,
    orgId = null,
    environment = 'production',
    date,
    mark,
    timeIn = null,
    method = 'Attendance',
    source = 'Attendance System',
    sheetSyncStatus = 'pending',
}) {
    const now = new Date();
    const filter = attendanceFilter(studentId, spreadsheetId, environment);
    await attendanceCollection.updateOne(filter, { $pull: { attendanceHistory: { date } } });
    await attendanceCollection.updateOne(
        filter,
        {
            $set: {
                name: studentName,
                spreadsheetId: attendanceScope(spreadsheetId),
                environment,
                ...(orgId ? { orgId } : {}),
                lastSeen: now,
                lastSheetsCheckAt: now,
                sheetSyncStatus,
                ...(sheetSyncStatus === 'verified' ? { lastSheetsSyncAt: now } : {}),
            },
            $setOnInsert: { createdAt: now },
            $push: {
                attendanceHistory: {
                    date,
                    mark,
                    timeIn,
                    method,
                    source,
                    updatedAt: now,
                },
            },
        },
        { upsert: true },
    );
    try {
        await syncStudentAttendanceSummaryToSheet(studentId, spreadsheetId, environment);
    } catch (err) {
        console.error(`Attendance summary sheet sync failed for ${studentName}:`, err.message);
    }
}

async function removeAttendanceFromSystem(studentId, spreadsheetId, date, environment = 'production') {
    await attendanceCollection.updateOne(
        attendanceFilter(studentId, spreadsheetId, environment),
        {
            $pull: { attendanceHistory: { date } },
            $set: {
                lastSheetsCheckAt: new Date(),
                sheetSyncStatus: 'pending',
            },
        },
    );
    try {
        await syncStudentAttendanceSummaryToSheet(studentId, spreadsheetId, environment);
    } catch (err) {
        console.error(`Attendance summary sheet sync failed for ${studentId}:`, err.message);
    }
}

async function clearAttendanceDateFromSystem(studentId, spreadsheetId, date, environment = 'production') {
    const checkedAt = new Date();
    await attendanceCollection.updateOne(
        attendanceFilter(studentId, spreadsheetId, environment),
        {
            $pull: { attendanceHistory: { date } },
            $set: {
                lastSheetsCheckAt: checkedAt,
                lastSheetsSyncAt: checkedAt,
                sheetSyncStatus: 'verified',
            },
        },
    );
    try {
        await syncStudentAttendanceSummaryToSheet(studentId, spreadsheetId, environment);
    } catch (err) {
        console.error(`Attendance summary sheet sync failed for ${studentId}:`, err.message);
    }
}

async function updateAttendanceMarkFromSheet(studentId, spreadsheetId, entryDate, date, mark, environment = 'production') {
    const checkedAt = new Date();
    await attendanceCollection.updateOne(
        attendanceFilter(studentId, spreadsheetId, environment),
        {
            $set: {
                'attendanceHistory.$[entry].date': date,
                'attendanceHistory.$[entry].mark': mark,
                lastSheetsCheckAt: checkedAt,
                lastSheetsSyncAt: checkedAt,
                sheetSyncStatus: 'verified',
            },
        },
        { arrayFilters: [{ 'entry.date': entryDate }] },
    );
    try {
        await syncStudentAttendanceSummaryToSheet(studentId, spreadsheetId, environment);
    } catch (err) {
        console.error(`Attendance summary sheet sync failed for ${studentId}:`, err.message);
    }
}

async function updateAttendanceSheetSync(studentId, spreadsheetId, status, checkedAt = new Date(), environment = 'production') {
    await attendanceCollection.updateOne(
        attendanceFilter(studentId, spreadsheetId, environment),
        {
            $set: {
                lastSheetsCheckAt: checkedAt,
                sheetSyncStatus: status,
                ...(status === 'verified' ? { lastSheetsSyncAt: checkedAt } : {}),
            },
        },
    );
}

// Write and read the cell back. A successful Sheets API write without
// verification can still leave the dashboard and spreadsheet disagreeing.
async function ensureAttendanceSheetMark(sheetEntry, dateLabel, mark) {
    await markAttendanceCell(
        sheetEntry.sheetName,
        sheetEntry.rowNumber,
        dateLabel,
        mark,
        sheetEntry.spreadsheetId,
    );
    const actual = await getAttendanceCell(
        sheetEntry.sheetName,
        sheetEntry.rowNumber,
        dateLabel,
        sheetEntry.spreadsheetId,
    );
    if (actual !== mark) {
        throw new Error(`Google Sheets verification failed: expected ${mark}, found ${actual || 'blank'}`);
    }
    return actual;
}

async function readTodaySheetMarks(spreadsheetId, todaySheet) {
    const cacheKey = spreadsheetId || 'ALL';
    const allStudents = [...((rosterCache[cacheKey] && rosterCache[cacheKey].data.values()) || [])];
    const studentsByRow = new Map(
        allStudents.map((student) => [`${student.sheetName}:${student.rowNumber}`, student]),
    );
    const marks = new Map();
    const target = getTargetForSpreadsheet(spreadsheetId);
    for (const sheet of target.sheets) {
        const columnIndex = await getOrCreateDateColumn(sheet.name, todaySheet, target.spreadsheetId);
        const columnLetter = columnNumberToLetter(columnIndex);
        const response = await sheetsService.spreadsheets.values.get({
            spreadsheetId: target.spreadsheetId,
            range: `${sheet.name}!${columnLetter}${ROW_START}:${columnLetter}${ROW_END}`,
        });
        for (let i = 0; i < (response.data.values || []).length; i++) {
            const student = studentsByRow.get(`${sheet.name}:${ROW_START + i}`);
            if (!student) continue;
            const rawMark = String(response.data.values[i]?.[0] || '').trim().toUpperCase();
            marks.set(student.studentName.toLowerCase(), {
                student,
                mark: ALLOWED_MARKS.includes(rawMark) ? rawMark : null,
            });
        }
    }
    return marks;
}

// MongoDB owns attendance state. Google Sheets is read only to import marks
// from deployments predating Mongo persistence; after that, Mongo values win
// and are projected back into the corresponding date cells.
async function reconcileAttendanceForOrg(spreadsheetId, orgId = null, environment = 'production') {
    const scopedSpreadsheetId = attendanceScope(spreadsheetId);
    await loadRosterIntoCache(spreadsheetId);
    const cacheKey = spreadsheetId || 'ALL';
    const allStudents = [...((rosterCache[cacheKey] && rosterCache[cacheKey].data.values()) || [])];
    const today = getTodayDateString();
    const legacyToday = getLegacyTodayDateString();
    const records = await attendanceCollection.find({
        spreadsheetId: scopedSpreadsheetId,
        environment,
        'attendanceHistory.date': { $in: [...new Set([today, legacyToday])] },
    }).toArray();
    const recordMap = new Map();
    for (const record of records) {
        const history = record.attendanceHistory || [];
        const entry = history.find((item) => item.date === today)
            || history.find((item) => {
                if (item.date !== legacyToday || !item.updatedAt) return false;
                const updatedAt = new Date(item.updatedAt);
                return !Number.isNaN(updatedAt.getTime()) && getManilaDateKey(updatedAt) === today;
            });
        if (entry) recordMap.set(String(record.studentId || '').toLowerCase(), { record, entry });
    }

    const result = new Map();
    let sheetMarks;
    try {
        sheetMarks = await readTodaySheetMarks(spreadsheetId, getTodaySheetLabel());
    } catch (err) {
        console.error(`Attendance Sheets reconciliation read failed for ${scopedSpreadsheetId}:`, err.message);
        sheetMarks = null;
    }

    for (const student of allStudents) {
        const key = student.studentName.toLowerCase();
        const systemEntry = recordMap.get(key);
        const systemMark = systemEntry?.entry?.mark;
        const validSystemMark = ALLOWED_MARKS.includes(systemMark) ? systemMark : null;
        const sheetMark = sheetMarks?.get(key)?.mark || null;
        let sheetSyncStatus = systemEntry?.record?.sheetSyncStatus || (sheetMarks ? 'verified' : 'unavailable');

        if (systemEntry && systemEntry.entry.date !== today) {
            await updateAttendanceMarkFromSheet(
                student.studentName,
                scopedSpreadsheetId,
                systemEntry.entry.date,
                today,
                validSystemMark,
                environment,
            );
        }

        if (systemEntry && sheetMarks && sheetMark !== validSystemMark) {
            try {
                if (validSystemMark) {
                    await ensureAttendanceSheetMark(student, getTodaySheetLabel(), validSystemMark);
                } else {
                    await clearAttendanceCell(student.sheetName, student.rowNumber, getTodaySheetLabel(), scopedSpreadsheetId);
                }
                sheetSyncStatus = 'verified';
                await updateAttendanceSheetSync(student.studentName, scopedSpreadsheetId, 'verified', new Date(), environment);
            } catch (err) {
                sheetSyncStatus = 'failed';
                console.error(`MongoDB-to-Sheets attendance sync failed for ${student.studentName}:`, err.message);
                await updateAttendanceSheetSync(student.studentName, scopedSpreadsheetId, 'failed', new Date(), environment);
            }
        } else if (!systemEntry && sheetMark && sheetMarks) {
            // One-time compatibility import for a mark that predates MongoDB
            // persistence. Subsequent reads always prefer the MongoDB record.
            await recordAttendanceInSystem({
                studentId: student.studentName,
                studentName: student.studentName,
                spreadsheetId: scopedSpreadsheetId,
                orgId,
                environment,
                date: today,
                mark: sheetMark,
                method: 'Legacy Google Sheets Import',
                source: 'Legacy Google Sheets Import',
                sheetSyncStatus: 'verified',
            });
            result.set(key, { student, mark: sheetMark, sheetSyncStatus: 'verified' });
            continue;
        }

        result.set(key, { student, mark: validSystemMark, sheetSyncStatus });
    }
    return { students: allStudents, marks: result, sheetAvailable: !!sheetMarks };
}

const scannerSessionAttempts = new Map();
app.get('/api/scanner/admin-status', requireAuth, async (req, res) => {
    try {
        const orgCtx = getActiveOrgContext(req);
        const settings = await getOrganizationSettings(orgCtx.orgId, orgCtx.environment);
        return res.json({
            status: 'success',
            enabled: settings.attendance?.adminScannerEnabled === true,
        });
    } catch (err) {
        console.error('admin scanner settings read error:', err.message);
        return res.status(500).json({ status: 'error', message: 'Could not load Admin scanner availability.' });
    }
});

app.post('/api/scanner/session', (req, res) => {
    const now = Date.now();
    const address = req.ip || req.socket.remoteAddress || 'unknown';
    const previous = scannerSessionAttempts.get(address);
    const attempt = previous && now - previous.windowStartedAt < 60000
        ? previous
        : { windowStartedAt: now, count: 0 };
    if (attempt.count >= 60) {
        return res.status(429).json({ status: 'error', message: 'Too many scanner session requests. Please retry shortly.' });
    }
    attempt.count++;
    scannerSessionAttempts.set(address, attempt);
    if (scannerSessionAttempts.size > 10000) {
        for (const [key, value] of scannerSessionAttempts) {
            if (now - value.windowStartedAt >= 60000) scannerSessionAttempts.delete(key);
        }
    }

    const primaryOrg = ALL_ORG_META.find((organization) => organization.spreadsheetId === PRIMARY_SPREADSHEET_ID);
    const organizationId = primaryOrg?.orgId || PRIMARY_SPREADSHEET_ID;
    const token = jwt.sign({
        tokenType: 'scanner',
        username: 'public-scanner',
        role: 'Public Scanner',
        spreadsheetId: PRIMARY_SPREADSHEET_ID,
        organisationIds: [organizationId],
        environmentAccess: ['production'],
        permissions: ['modify_attendance'],
    }, JWT_SECRET, { algorithm: JWT_ALGORITHM, expiresIn: '1h' });
    return res.json({ status: 'success', token, organizationId, environment: 'production' });
});

app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body || {};
    const normalizedUsername = String(username || '').trim().toLowerCase();
    if (!normalizedUsername || typeof password !== 'string' || !password) {
        return res.status(400).json({ status: 'error', message: 'Username and password are required.' });
    }

    const completeLogin = (identity) => {
        const spreadsheetId = getSpreadsheetIdForAdmin();
        const permissions = Array.isArray(identity.permissions) ? identity.permissions : [];
        const token = jwt.sign({
            adminId: identity.username.toLowerCase(),
            username: identity.username.toLowerCase(),
            name: identity.name || identity.username,
            role: identity.role || 'Administrator',
            spreadsheetId,
            organisationIds: Array.isArray(identity.organisationIds) ? identity.organisationIds : [],
            environmentAccess: Array.isArray(identity.environmentAccess) ? identity.environmentAccess : [],
            permissions,
        }, JWT_SECRET, { algorithm: JWT_ALGORITHM, expiresIn: '8h' });
        return res.json({
            status: 'success',
            token,
            adminId: identity.username,
            name: identity.name || identity.username,
            role: identity.role || 'Administrator',
            permissions,
        });
    };

    const passwordMatchesHash = (storedHash, salt) => {
        try {
            const expected = Buffer.from(String(storedHash || ''), 'hex');
            const actual = crypto.scryptSync(password, salt, 64);
            return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
        } catch (err) {
            console.error('administrator hash check error:', err.message);
            return false;
        }
    };

    if (normalizedUsername === BOOTSTRAP_ADMIN_USERNAME && BOOTSTRAP_ADMIN_PASSWORD_HASH) {
        if (passwordMatchesHash(BOOTSTRAP_ADMIN_PASSWORD_HASH.toString('hex'), normalizedUsername)) {
            return completeLogin({
                username: normalizedUsername,
                role: 'Owner / Super Admin',
                organisationIds: ['*'],
                environmentAccess: ['*'],
                permissions: ['*'],
            });
        }
        return res.status(401).json({ status: 'error', message: 'Invalid credentials' });
    }
    if (!dbReady || !AdminModel) {
        return res.status(503).json({ status: 'error', message: 'Administrator database is temporarily unavailable.' });
    }
    return AdminModel.findOne({ username: normalizedUsername, enabled: true }).lean()
        .then((admin) => {
            if (!admin || !passwordMatchesHash(admin.passwordHash, normalizedUsername)) {
                return res.status(401).json({ status: 'error', message: 'Invalid credentials' });
            }
            return completeLogin(admin);
        })
        .catch((err) => {
            console.error('administrator login error:', err.message);
            return res.status(500).json({ status: 'error', message: 'Unable to authenticate administrator.' });
        });
});

app.get('/api/auth/status', requireAuth, (req, res) => {
    return res.json({ status: 'success', admin: req.admin.username, role: req.admin.role, permissions: req.admin.permissions || [], environmentAccess: req.admin.environmentAccess || ['*'] });
});

app.get('/api/settings', requireAuth, requirePermission('modify_settings'), async (req, res) => {
    if (!SettingsModel) return res.status(503).json({ status: 'error', message: 'Settings require MongoDB to be connected.' });
    const orgCtx = getActiveOrgContext(req);
    if (!orgCtx?.orgId) return res.status(400).json({ status: 'error', message: 'Select an organisation first.' });
    const environment = activeEnvironment(req);
    const currentSettings = await getOrganizationSettings(orgCtx.orgId, environment);
    return res.json({ status: 'success', organisation: orgCtx, environment, settings: publicSettings(currentSettings) });
});

app.get('/api/settings/telegram/discovery', requireAuth, requirePermission('modify_settings'), async (req, res) => {
    if (!SettingsModel) return res.status(503).json({ status: 'error', message: 'Settings require MongoDB to be connected.' });
    const orgCtx = getActiveOrgContext(req);
    if (!orgCtx?.orgId) return res.status(400).json({ status: 'error', message: 'Select an organisation first.' });

    const environment = activeEnvironment(req);
    const settings = await getOrganizationSettings(orgCtx.orgId, environment);
    const config = settings.telegramBot || {};
    const result = {
        status: 'success',
        bot: {
            tokenConfigured: Boolean(TELEGRAM_BOT_TOKEN),
            connected: false,
            username: null,
            error: null,
            webhookConfigured: false,
            polling: telegramPolling,
            pollerLockHeld: isTelegramPollerLockHeld(),
            databaseReady: TELEGRAM_LOCK_USE_POSTGRES ? replitDbReady : dbReady,
            databaseBackend: TELEGRAM_LOCK_USE_POSTGRES ? 'PostgreSQL' : 'MongoDB',
            databaseUrlConfigured: TELEGRAM_LOCK_USE_POSTGRES,
            databaseError: replitDbLastError || null,
            pollingError: telegramPollingLastError || null,
        },
        selectedGroupId: String(config.adminGroupId || ''),
        discoveredGroups: await getTelegramDiscoveredGroups(orgCtx.orgId, environment),
    };

    if (!TELEGRAM_BOT_TOKEN) {
        result.bot.error = 'TELEGRAM_BOT_TOKEN (or TELEGRAM_TOKEN) is missing from the Render environment.';
        return res.json(result);
    }

    try {
        const bot = await telegramApi('getMe');
        telegramBotId = bot.id || telegramBotId;
        telegramBotUsername = bot.username || telegramBotUsername;
        result.bot.connected = true;
        result.bot.username = telegramBotUsername || null;
        try {
            const webhook = await telegramApi('getWebhookInfo');
            result.bot.webhookConfigured = Boolean(webhook?.url);
        } catch (err) {
            result.bot.pollingError = safeTelegramError(err);
        }
    } catch (err) {
        result.bot.error = safeTelegramError(err);
    }

    return res.json(result);
});

app.post('/api/settings/telegram/retry-database', requireAuth, requirePermission('modify_settings'), async (req, res) => {
    if (!TELEGRAM_LOCK_USE_POSTGRES) {
        if (!dbReady) {
            return res.status(503).json({
                status: 'error',
                databaseReady: false,
                message: 'MongoDB is not connected. Check MONGODB_URI and the MongoDB Atlas network access list.',
            });
        }
        if (!TELEGRAM_BOT_TOKEN) {
            return res.status(503).json({
                status: 'error',
                databaseReady: true,
                message: 'TELEGRAM_BOT_TOKEN (or TELEGRAM_TOKEN) is missing from the Render environment.',
            });
        }
        if (!telegramPolling) {
            telegramPollingPaused = false;
            telegramBotReadyPromise = null;
            await ensureTelegramBot();
        }
        return res.json({
            status: 'success',
            databaseReady: true,
            polling: telegramPolling,
            pollingError: telegramPollingLastError || null,
            message: telegramPolling
                ? 'MongoDB is connected and Telegram polling is active.'
                : 'MongoDB is connected. Telegram is retrying its singleton lease or bot connection.',
        });
    }

    try {
        const databaseReady = await connectReplitDb();
        if (!databaseReady) {
            return res.status(503).json({
                status: 'error',
                databaseReady: false,
                message: replitDbLastError || 'Replit Database connection is unavailable.',
            });
        }

        if (!telegramPolling && !telegramPollingPaused && TELEGRAM_BOT_TOKEN) {
            telegramBotReadyPromise = null;
            await ensureTelegramBot();
        }
        return res.json({
            status: 'success',
            databaseReady: true,
            polling: telegramPolling,
            pollingError: telegramPollingLastError || null,
            message: telegramPolling
                ? 'Replit Database connected and Telegram polling is active.'
                : 'Replit Database connected. Telegram polling is attempting to acquire the singleton lock.',
        });
    } catch (err) {
        replitDbLastError = describeReplitDbError(err);
        return res.status(502).json({
            status: 'error',
            databaseReady: false,
            message: `Replit Database connection failed: ${replitDbLastError}`,
        });
    }
});

app.post('/api/settings/telegram/connect-code', requireAuth, requirePermission('modify_settings'), async (req, res) => {
    if (!SettingsModel) return res.status(503).json({ status: 'error', message: 'Settings require MongoDB to be connected.' });
    const orgCtx = getActiveOrgContext(req);
    if (!orgCtx?.orgId) return res.status(400).json({ status: 'error', message: 'Select an organisation first.' });
    if (!isTelegramPollerLockBackendReady()) {
        return res.status(503).json({
            status: 'error',
            message: 'Telegram polling is waiting for its configured database lock backend. Check the database connection, then try again.',
        });
    }
    if (!TELEGRAM_BOT_TOKEN) {
        return res.status(503).json({ status: 'error', message: 'TELEGRAM_BOT_TOKEN (or TELEGRAM_TOKEN) is missing from the Render environment.' });
    }
    try {
        const bot = await telegramApi('getMe');
        telegramBotId = bot.id || telegramBotId;
        telegramBotUsername = bot.username || telegramBotUsername;
        const webhook = await telegramApi('getWebhookInfo');
        if (webhook?.url) {
            return res.status(409).json({
                status: 'error',
                message: 'Telegram has a webhook configured. Use “Switch bot to app polling” in settings first, then generate a group code.',
            });
        }
    } catch (err) {
        return res.status(502).json({ status: 'error', message: `Telegram connection failed: ${safeTelegramError(err)}` });
    }

    const code = crypto.randomBytes(6).toString('hex').toUpperCase();
    const environment = activeEnvironment(req);
    const challengeHash = crypto.createHash('sha256').update(code).digest('hex');
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + (15 * 60 * 1000));
    await telegramConnectChallengeCollection.insertOne({
        challengeHash,
        orgId: String(orgCtx.orgId),
        orgName: String(orgCtx.orgName || 'Selected organisation').slice(0, 150),
        environment,
        requesterUsername: req.admin.username,
        status: 'pending',
        createdAt,
        expiresAt,
    });
    return res.json({
        status: 'success',
        command: `/connect${telegramBotUsername ? `@${telegramBotUsername}` : ''} ${code}`,
        expiresAt,
        botUsername: telegramBotUsername || null,
    });
});

app.post('/api/settings/telegram/use-polling', requireAuth, requirePermission('modify_settings'), async (req, res) => {
    if (!TELEGRAM_BOT_TOKEN) {
        return res.status(503).json({ status: 'error', message: 'TELEGRAM_BOT_TOKEN (or TELEGRAM_TOKEN) is missing from the Render environment.' });
    }
    if (!isTelegramPollerLockBackendReady()) {
        return res.status(503).json({
            status: 'error',
            message: 'The webhook was not changed. The configured database must connect before the app can start a single Telegram poller.',
        });
    }
    try {
        await telegramApi('deleteWebhook', { drop_pending_updates: false });
        telegramPollingLastError = '';
        if (!telegramPolling) {
            telegramPollingPaused = false;
            telegramBotReadyPromise = null;
            telegramPollingPromise = null;
            await ensureTelegramBot();
        }
        return res.json({
            status: 'success',
            message: 'Webhook removed and pending updates preserved. Generate a group code in settings, send the displayed command in your group, then refresh the group list.',
        });
    } catch (err) {
        return res.status(502).json({ status: 'error', message: `Could not switch to app polling: ${safeTelegramError(err)}` });
    }
});

app.post('/api/settings/telegram/select-group', requireAuth, requirePermission('modify_settings'), async (req, res) => {
    if (!SettingsModel) return res.status(503).json({ status: 'error', message: 'Settings require MongoDB to be connected.' });
    const orgCtx = getActiveOrgContext(req);
    if (!orgCtx?.orgId) return res.status(400).json({ status: 'error', message: 'Select an organisation first.' });
    const environment = activeEnvironment(req);
    if (!TELEGRAM_BOT_TOKEN) {
        return res.status(503).json({ status: 'error', message: 'TELEGRAM_BOT_TOKEN (or TELEGRAM_TOKEN) is missing from the Render environment.' });
    }

    const groupId = String(req.body?.groupId || '').trim();
    if (!groupId) return res.status(400).json({ status: 'error', message: 'Choose a discovered Telegram group.' });
    const cacheKey = `${orgCtx.orgId}:${environment}:${groupId}`;
    const discovered = telegramDiscoveredGroupCache.has(cacheKey)
        ? telegramDiscoveredGroupCache.get(cacheKey)
        : await telegramDiscoveredGroupCollection.findOne({ orgId: String(orgCtx.orgId), environment, chatId: groupId });
    if (!discovered) {
        return res.status(404).json({ status: 'error', message: 'This group has not been discovered yet. Generate a code in settings, send the displayed command in the group, then refresh the list.' });
    }

    let chat;
    try {
        const bot = await telegramApi('getMe');
        telegramBotId = bot.id || telegramBotId;
        telegramBotUsername = bot.username || telegramBotUsername;
        chat = await telegramApi('getChat', { chat_id: groupId });
        if (!['group', 'supergroup'].includes(chat.type)) {
            return res.status(400).json({ status: 'error', message: 'Telegram override approvals require a group or supergroup, not a broadcast channel.' });
        }
        const botMember = await telegramApi('getChatMember', { chat_id: groupId, user_id: telegramBotId });
        if (!['administrator', 'creator'].includes(botMember.status)) {
            return res.status(400).json({
                status: 'error',
                message: `Promote @${telegramBotUsername || 'the bot'} to an administrator in this group so it can verify who approves overrides.`,
            });
        }
        await telegramApi('getChatAdministrators', { chat_id: groupId });
    } catch (err) {
        return res.status(400).json({ status: 'error', message: `Telegram could not validate this group: ${safeTelegramError(err)}` });
    }

    const previous = await getOrganizationSettings(orgCtx.orgId, environment);
    const next = deepMergeSettings(previous, { telegramBot: { adminGroupId: groupId } });
    await SettingsModel.updateOne(
        { orgId: orgCtx.orgId },
        { $set: { [`environments.${environment}`]: next, updatedBy: req.admin.username, updatedAt: new Date() }, $setOnInsert: { orgId: orgCtx.orgId } },
        { upsert: true },
    );
    await writeActivityLog(req, {
        category: 'Telegram',
        action: 'connect_override_group',
        target: chat.title || groupId,
        result: 'SUCCESS',
        environment,
    });
    return res.json({
        status: 'success',
        group: { chatId: groupId, title: chat.title || discovered.title, type: chat.type },
        settings: publicSettings(next),
    });
});

app.patch('/api/settings', requireAuth, requirePermission('modify_settings'), async (req, res) => {
    if (!SettingsModel) return res.status(503).json({ status: 'error', message: 'Settings require MongoDB to be connected.' });
    const orgCtx = getActiveOrgContext(req);
    if (!orgCtx?.orgId) return res.status(400).json({ status: 'error', message: 'Select an organisation first.' });
    const environment = activeEnvironment(req);
    const previous = await getOrganizationSettings(orgCtx.orgId, environment);
    const incoming = req.body && typeof req.body === 'object' ? req.body : {};
    if (environment === 'production' && previous.security?.productionLock && req.admin?.role !== 'Owner / Super Admin') {
        return res.status(403).json({ status: 'error', message: 'Production settings are locked. Ask the Owner / Super Admin to unlock or update them.' });
    }
    if (environment === 'production'
        && previous.security?.requireConfirmationForProductionModifications
        && req.headers['x-confirm-production-change'] !== 'true') {
        return res.status(428).json({ status: 'error', message: 'Confirm the production settings change before saving.' });
    }
    const next = deepMergeSettings(previous, incoming);
    if (Object.prototype.hasOwnProperty.call(incoming, 'attendance')) {
        if (!incoming.attendance || typeof incoming.attendance !== 'object' || Array.isArray(incoming.attendance)
            || !isValidScanTimeWindow(next.attendance?.startTime, next.attendance?.endTime)) {
            return res.status(400).json({
                status: 'error',
                message: 'Set valid scan times in 24-hour HH:MM format, with the end time later than the start time.',
            });
        }
    }
    for (const key of ['discordBot', 'telegramBot', 'discordWebhook']) {
        if (next[key] && previous[key]) {
            for (const secret of ['token', 'url']) {
                if (typeof next[key][secret] === 'string' && (next[key][secret].startsWith('••••') || next[key][secret] === '')) {
                    next[key][secret] = previous[key][secret] || '';
                }
            }
        }
    }
    await SettingsModel.updateOne(
        { orgId: orgCtx.orgId },
        { $set: { [`environments.${environment}`]: next, updatedBy: req.admin.username, updatedAt: new Date() }, $setOnInsert: { orgId: orgCtx.orgId } },
        { upsert: true },
    );
    await writeActivityLog(req, { category: 'Settings', action: 'modify', target: environment, previousValue: publicSettings(previous), newValue: publicSettings(next), result: 'SUCCESS' });
    return res.json({ status: 'success', environment, settings: publicSettings(next) });
});

app.post('/api/system/restart', requireAuth, async (req, res) => {
    if (req.admin?.role !== 'Owner / Super Admin') {
        return res.status(403).json({ status: 'error', message: 'Only the Owner / Super Admin can restart the site.' });
    }
    if (appRestartRequested) {
        return res.status(409).json({ status: 'error', message: 'A site restart is already in progress.' });
    }

    appRestartRequested = true;
    await writeActivityLog(req, {
        category: 'System',
        action: 'restart',
        target: 'Application and database connections',
        result: 'REQUESTED',
    });
    res.status(202).json({
        status: 'success',
        message: 'The app is shutting down and will restart with fresh database connections.',
    });

    const finishRestart = () => process.exit(APP_RESTART_EXIT_CODE);
    setTimeout(async () => {
        const forceExitTimer = setTimeout(() => {
            server.closeAllConnections?.();
            finishRestart();
        }, 10000);
        forceExitTimer.unref();

        try {
            await stopTelegramPolling({ pause: false });
        } catch (err) {
            await logDiscordFailure('telegram-polling-shutdown', err);
        }

        const shutdownTasks = [
            new Promise((resolve) => {
                server.close(() => resolve());
                server.closeIdleConnections?.();
            }),
        ];
        if (mongoose.connection.readyState !== 0) shutdownTasks.push(mongoose.disconnect());
        if (replitDbPool) {
            const pool = replitDbPool;
            replitDbPool = null;
            shutdownTasks.push(pool.end());
        }
        if (discordBotClient) {
            const client = discordBotClient;
            discordBotClient = null;
            shutdownTasks.push(Promise.resolve().then(() => client.destroy()));
        }

        await Promise.allSettled(shutdownTasks);
        clearTimeout(forceExitTimer);
        finishRestart();
    }, 250).unref();
});

app.get('/api/settings/logs', requireAuth, requirePermission('view_logs'), async (req, res) => {
    if (!ActivityLogModel) return res.status(503).json({ status: 'error', message: 'Logs require MongoDB to be connected.' });
    const orgCtx = getActiveOrgContext(req);
    const filter = {};
    if (orgCtx?.orgId) filter.orgId = orgCtx.orgId;

    const requestedEnvironment = String(req.query.environment || activeEnvironment(req)).trim().toLowerCase();
    if (ENVIRONMENTS.includes(requestedEnvironment)) filter.environment = requestedEnvironment;

    const level = String(req.query.level || '').trim().toUpperCase();
    if (['ERROR', 'WARN', 'INFO', 'DEBUG', 'VERBOSE'].includes(level)) filter.level = level;

    const category = String(req.query.category || '').trim();
    if (category) filter.category = new RegExp(escapeRegExp(category), 'i');

    const user = String(req.query.user || '').trim();
    if (user) filter.administrator = new RegExp(escapeRegExp(user), 'i');

    const device = String(req.query.device || '').trim();
    if (device) filter.component = new RegExp(escapeRegExp(device), 'i');

    const search = String(req.query.search || '').trim();
    if (search) {
        filter.$or = [
            { category: new RegExp(escapeRegExp(search), 'i') },
            { action: new RegExp(escapeRegExp(search), 'i') },
            { target: new RegExp(escapeRegExp(search), 'i') },
            { error: new RegExp(escapeRegExp(search), 'i') },
            { result: new RegExp(escapeRegExp(search), 'i') },
            { source: new RegExp(escapeRegExp(search), 'i') },
        ];
    }

    const from = req.query.from ? new Date(req.query.from) : null;
    const to = req.query.to ? new Date(req.query.to) : null;
    if (from && !Number.isNaN(from.getTime())) {
        filter.timestamp = { ...(filter.timestamp || {}), $gte: from };
    }
    if (to && !Number.isNaN(to.getTime())) {
        filter.timestamp = { ...(filter.timestamp || {}), $lte: to };
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const logs = await ActivityLogModel.find(filter).sort({ timestamp: -1 }).limit(limit).lean();
    return res.json({ status: 'success', logs, environment: requestedEnvironment, total: logs.length });
});

app.get('/api/administrators', requireAuth, requirePermission('manage_administrators'), async (req, res) => {
    if (!AdminModel) return res.status(503).json({ status: 'error', message: 'Administrator management requires MongoDB.' });
    const orgCtx = getActiveOrgContext(req);
    const filter = orgCtx?.orgId ? { organisationIds: orgCtx.orgId } : {};
    const administrators = await AdminModel.find(filter).select('-passwordHash').sort({ createdAt: 1 }).lean();
    return res.json({ status: 'success', administrators });
});

app.post('/api/administrators', requireAuth, requirePermission('manage_administrators'), async (req, res) => {
    if (!AdminModel) return res.status(503).json({ status: 'error', message: 'Administrator management requires MongoDB.' });
    const { name, username, password, role = 'Staff/Admin', organisationIds = [], environmentAccess = [], permissions = [], allowedCommands = [], allowedSheets = [], attendancePermissions = [], enabled = true } = req.body || {};
    if (!name || !username || !password) return res.status(400).json({ status: 'error', message: 'name, username, and password are required.' });
    if (!Array.isArray(environmentAccess) || environmentAccess.some((item) => !ENVIRONMENTS.includes(item))) return res.status(400).json({ status: 'error', message: 'Invalid environment access.' });
    if (!Array.isArray(organisationIds) || organisationIds.length !== 1) {
        return res.status(400).json({ status: 'error', message: 'Select exactly one organization for this administrator.' });
    }
    const selectedOrgId = String(organisationIds[0]).trim();
    const orgCtx = getActiveOrgContext(req);
    if (!orgCtx?.orgId || selectedOrgId !== orgCtx.orgId) {
        return res.status(400).json({ status: 'error', message: 'The administrator must be assigned to the currently selected organization.' });
    }
    const creatorOrgIds = req.admin.organisationIds || ['*'];
    if (!creatorOrgIds.includes('*') && !creatorOrgIds.includes(selectedOrgId)) {
        return res.status(403).json({ status: 'error', message: 'You cannot assign an administrator outside your organization.' });
    }
    if (!ALL_ORG_META.some((org) => org.orgId === selectedOrgId)) {
        return res.status(400).json({ status: 'error', message: 'Selected organization was not found.' });
    }
    const normalizedUsername = String(username).trim().toLowerCase();
    const passwordHash = crypto.scryptSync(String(password), normalizedUsername, 64).toString('hex');
    try {
        const admin = await AdminModel.create({ name: String(name).trim(), username: normalizedUsername, passwordHash, role, organisationIds: [selectedOrgId], environmentAccess, permissions, allowedCommands, allowedSheets, attendancePermissions, enabled, createdBy: req.admin.username });
        await writeActivityLog(req, { category: 'Administrators & Permissions', action: 'create', target: normalizedUsername, result: 'SUCCESS' });
        const result = admin.toObject();
        delete result.passwordHash;
        return res.status(201).json({ status: 'success', administrator: result });
    } catch (err) {
        if (err?.code === 11000) return res.status(409).json({ status: 'error', message: 'Username already exists.' });
        return res.status(500).json({ status: 'error', message: 'Unable to create administrator.' });
    }
});

app.delete('/api/administrators/:username', requireAuth, requirePermission('manage_administrators'), async (req, res) => {
    if (!AdminModel) return res.status(503).json({ status: 'error', message: 'Administrator management requires MongoDB.' });
    const username = String(req.params.username || '').trim().toLowerCase();
    if (!username) return res.status(400).json({ status: 'error', message: 'Administrator username is required.' });
    if (username === String(req.admin.username || '').toLowerCase()) {
        return res.status(400).json({ status: 'error', message: 'You cannot remove your own administrator account.' });
    }
    const orgCtx = getActiveOrgContext(req);
    if (!orgCtx?.orgId) return res.status(400).json({ status: 'error', message: 'Select an organization first.' });
    const administrator = await AdminModel.findOne({
        username,
        organisationIds: orgCtx.orgId,
    }).select('-passwordHash').lean();
    if (!administrator) {
        return res.status(404).json({ status: 'error', message: 'Administrator was not found in the selected organization.' });
    }
    if (administrator.role === 'Owner / Super Admin') {
        return res.status(403).json({ status: 'error', message: 'Super Admin accounts cannot be removed here.' });
    }
    try {
        await AdminModel.deleteOne({ _id: administrator._id });
        await writeActivityLog(req, {
            category: 'Administrators & Permissions',
            action: 'delete',
            target: username,
            previousValue: {
                name: administrator.name,
                role: administrator.role,
                organisationIds: administrator.organisationIds,
                permissions: administrator.permissions,
            },
            result: 'SUCCESS',
        });
        return res.json({ status: 'success', username });
    } catch (err) {
        console.error('administrator delete error:', err.message);
        return res.status(500).json({ status: 'error', message: 'Unable to remove administrator.' });
    }
});

const INTEGRATION_PERMISSIONS = {
    discord: 'manage_discord',
    telegram: 'manage_telegram',
    webhook: 'manage_webhook',
};

app.post('/api/integrations/:service/:action', requireAuth, async (req, res) => {
    const { service, action } = req.params;
    const permission = INTEGRATION_PERMISSIONS[service];
    if (!permission || !['status', 'test', 'reconnect', 'disconnect'].includes(action)
        || (action === 'status' && service === 'webhook')) {
        return res.status(404).json({ status: 'error', message: 'Unsupported integration action.' });
    }
    if (!hasPermission(req, permission)) {
        return res.status(403).json({ status: 'error', message: `Missing permission: ${permission}` });
    }
    try {
        if (service === 'discord') {
            if (action === 'disconnect') {
                if (discordBotClient) await discordBotClient.destroy();
                discordBotClient = null;
                discordBotReadyPromise = null;
                return res.json({ status: 'success', service, action, connected: false });
            }
            if (action === 'reconnect') {
                if (discordBotClient) await discordBotClient.destroy();
                discordBotClient = null;
                discordBotReadyPromise = null;
            }
            const connected = await ensureDiscordBot();
            if (!connected || !discordBotClient?.isReady()) {
                const message = DISCORD_BOT_TOKEN
                        ? 'Discord could not connect. Check DISCORD_BOT_TOKEN (or DISCORD_TOKEN) in the Render Environment and review the application logs.'
                        : 'Set DISCORD_BOT_TOKEN in the Render Environment, then restart or reconnect the app.';
                return res.status(502).json({ status: 'error', service, action, connected: false, message });
            }
            if (action === 'test') {
                const channel = await getDiscordChannel();
                await channel.send({
                    content: 'Estrada Attendance Discord connection test.',
                    allowedMentions: { parse: [] },
                });
                return res.json({
                    status: 'success',
                    service,
                    action,
                    connected: true,
                    target: `${channel.guild?.name || 'Discord'} / #${channel.name || channel.id}`,
                    message: 'Discord connection test sent successfully.',
                });
            }
            const channel = await getDiscordChannel();
            return res.json({
                status: 'success',
                service,
                action,
                connected: true,
                target: `${channel.guild?.name || 'Discord'} / #${channel.name || channel.id}`,
                message: action === 'status'
                    ? 'Discord bot connected and the notification channel is ready.'
                    : 'Discord bot reconnected and the notification channel is ready.',
            });
        }
        if (service === 'telegram') {
            if (action === 'disconnect') {
                await stopTelegramPolling();
                telegramBotReadyPromise = null;
                return res.json({
                    status: 'success',
                    service,
                    action,
                    connected: false,
                    polling: false,
                    message: 'Telegram polling paused. Outbound Telegram notifications remain available.',
                });
            }
            if (action === 'reconnect') {
                await stopTelegramPolling({ pause: false });
                telegramBotReadyPromise = null;
            }
            if (action === 'test' || action === 'status') {
                if (!TELEGRAM_BOT_TOKEN) {
                    return res.status(502).json({
                        status: 'error',
                        service,
                        action,
                        connected: false,
                        message: 'Set TELEGRAM_BOT_TOKEN in the Render Environment, then restart or reconnect the app.',
                    });
                }
                const bot = await telegramApi('getMe');
                return res.json({
                    status: 'success',
                    service,
                    action,
                    connected: true,
                    polling: telegramPolling,
                    pollingError: telegramPollingLastError || null,
                    username: bot.username || null,
                    message: `Telegram API connection succeeded${bot.username ? ` as @${bot.username}` : ''}.${telegramPolling ? ' Polling is active.' : ' Polling is not active yet.'}`,
                });
            }
            const connected = await ensureTelegramBot();
            return res.json({
                status: connected ? 'success' : 'error',
                service,
                action,
                connected,
                polling: telegramPolling,
                pollingError: telegramPollingLastError || null,
                message: connected
                    ? (telegramPolling ? 'Telegram bot connected and polling is active.' : `Telegram bot connected; polling is waiting for the ${telegramPollerLockBackend()} singleton lock.`)
                    : 'Telegram bot connection failed. Check TELEGRAM_BOT_TOKEN and the application logs.',
            });
        }
        const orgCtx = getActiveOrgContext(req);
        const settingsDoc = await SettingsModel?.findOne({ orgId: orgCtx.orgId }).lean();
        const configuredUrl = settingsDoc?.environments?.[activeEnvironment(req)]?.discordWebhook?.url || '';
        const webhookUrl = configuredUrl.startsWith('••••') ? '' : configuredUrl;
        if (!/^https:\/\/discord(?:app)?\.com\/api\/webhooks\//i.test(webhookUrl)) {
            return res.status(400).json({ status: 'error', message: 'A valid HTTPS Discord webhook URL is not configured.' });
        }
        const response = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: 'Estrada Attendance webhook connection test.' }),
        });
        if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}.`);
        return res.json({ status: 'success', service, action, connected: true });
    } catch (err) {
        console.error(`Integration ${service}/${action} failed:`, err.message);
        return res.status(502).json({ status: 'error', service, action, connected: false, message: err.message });
    }
});

// ─── ORGANIZATIONS (multi-tenant onboarding & management) ──────────────────
// Any logged-in administrator can create unlimited organizations. Each one is
// backed by its own Google Sheet and is fully isolated: attendance data is
// only ever read/written against that organization's spreadsheetId.

app.get('/api/organizations', requireAuth, async (req, res) => {
    if (!DB_ENABLED || !OrganizationModel) {
        return res.status(503).json({ status: 'error', message: 'Organizations require MongoDB to be connected.' });
    }
    try {
        const accessFilter = req.admin.organisationIds && !req.admin.organisationIds.includes('*')
            ? { _id: { $in: req.admin.organisationIds } }
            : {};
        const orgs = await OrganizationModel.find(accessFilter).sort({ builtIn: -1, createdAt: 1 }).lean();
        const availableOrgs = orgs.filter((organization) => !isExcludedOrganization(organization));
        return res.json({
            status: 'success',
            organizations: availableOrgs.map((o) => ({
                id: String(o._id),
                name: o.name,
                spreadsheetId: o.spreadsheetId,
                boysSheet: o.boysSheet || null,
                girlsSheet: o.girlsSheet || null,
                builtIn: !!o.builtIn,
                environment: o.environment || 'production',
                environmentConfigs: o.environmentConfigs || {},
            })),
        });
    } catch (err) {
        console.error('organizations list error:', err);
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.get('/api/organizations/service-account', requireAuth, async (req, res) => {
    try {
        return res.json({ status: 'success', email: googleCredentials?.client_email || null });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: 'Could not read service account email.' });
    }
});

function extractSpreadsheetId(input) {
    if (!input) return null;
    const trimmed = input.trim();
    const match = trimmed.match(/\/d\/([a-zA-Z0-9-_]+)/);
    if (match) return match[1];
    // Assume the raw ID was pasted directly
    if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) return trimmed;
    return null;
}

// Attempts to read a spreadsheet's tab list and auto-detect which sheets hold
// the boys/girls rosters. Falls back to needsManualMapping so the onboarding
// wizard can let the admin pick explicitly.
async function detectOrgSheets(spreadsheetId) {
    const meta = await sheetsService.spreadsheets.get({ spreadsheetId, includeGridData: false });
    const titles = (meta.data.sheets || []).map((s) => s.properties.title);
    const boysMatches = titles.filter((t) => /boy/i.test(t));
    const girlsMatches = titles.filter((t) => /girl/i.test(t));
    const boysSheet = boysMatches.length === 1 ? boysMatches[0] : null;
    const girlsSheet = girlsMatches.length === 1 ? girlsMatches[0] : null;
    const needsManualMapping = !boysSheet || !girlsSheet;
    return { titles, boysSheet, girlsSheet, needsManualMapping };
}

async function countRosterNames(spreadsheetId, sheetName) {
    if (!sheetName) return 0;
    try {
        const range = `${sheetName}!B${ROW_START}:B${ROW_END}`;
        const response = await sheetsService.spreadsheets.values.get({ spreadsheetId, range });
        return (response.data.values || []).map((r) => (r[0] || '').toString().trim()).filter(Boolean).length;
    } catch (err) {
        return 0;
    }
}

app.post('/api/organizations', requireAuth, requirePermission('manage_organisations'), async (req, res) => {
    if (!DB_ENABLED || !OrganizationModel) {
        return res.status(503).json({ status: 'error', message: 'Organizations require MongoDB to be connected.' });
    }
    const { name, spreadsheetUrl } = req.body;
    const environment = String(req.body.environment || 'production').toLowerCase();
    if (!name || !spreadsheetUrl) return res.status(400).json({ status: 'error', message: 'name and spreadsheetUrl are required' });
    if (!ENVIRONMENTS.includes(environment)) return res.status(400).json({ status: 'error', message: 'Invalid environment.' });
    const spreadsheetId = extractSpreadsheetId(spreadsheetUrl);
    if (!spreadsheetId) return res.status(400).json({ status: 'error', message: 'Could not parse a spreadsheet ID from that URL.' });

    try {
        let detection;
        let serviceAccountEmail = null;
        serviceAccountEmail = googleCredentials?.client_email || null;
        try {
            detection = await detectOrgSheets(spreadsheetId);
        } catch (err) {
            return res.status(400).json({
                status: 'error',
                message: `Could not access this spreadsheet. Share it with the service account email below (Editor access), then try again.`,
                serviceAccountEmail,
            });
        }

        const org = await OrganizationModel.create({
            name: name.trim(),
            spreadsheetId,
            environment,
            environmentConfigs: req.body.environmentConfigs && typeof req.body.environmentConfigs === 'object' ? req.body.environmentConfigs : {},
            boysSheet: detection.boysSheet,
            girlsSheet: detection.girlsSheet,
            builtIn: false,
            createdBy: req.admin.username,
        });
        await SettingsModel?.updateOne(
            { orgId: String(org._id) },
            { $setOnInsert: { orgId: String(org._id), environments: createDefaultSettingsDocument() } },
            { upsert: true },
        );
        await refreshDynamicOrgTargets();

        const [totalBoys, totalGirls] = await Promise.all([
            countRosterNames(spreadsheetId, detection.boysSheet),
            countRosterNames(spreadsheetId, detection.girlsSheet),
        ]);

        return res.json({
            status: 'success',
            organization: { id: String(org._id), name: org.name, spreadsheetId, boysSheet: detection.boysSheet, girlsSheet: detection.girlsSheet },
            availableSheets: detection.titles,
            needsManualMapping: detection.needsManualMapping,
            totalBoys, totalGirls, totalStudents: totalBoys + totalGirls,
            serviceAccountEmail,
            warning: 'Facial recognition attendance is not yet available for new organizations — only QR/manual attendance methods are supported today.',
        });
    } catch (err) {
        console.error('organizations create error:', err);
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

// Manual fallback when auto-detection can't confidently tell boys/girls sheets apart.
app.post('/api/organizations/:id/sheets', requireAuth, requirePermission('manage_google_sheets'), async (req, res) => {
    if (!DB_ENABLED || !OrganizationModel) return res.status(503).json({ status: 'error', message: 'Organizations require MongoDB.' });
    const { boysSheet, girlsSheet } = req.body;
    if (!boysSheet && !girlsSheet) return res.status(400).json({ status: 'error', message: 'Provide at least one of boysSheet/girlsSheet' });
    try {
        const org = await OrganizationModel.findById(req.params.id);
        if (!org) return res.status(404).json({ status: 'error', message: 'Organization not found' });
        if (boysSheet) org.boysSheet = boysSheet;
        if (girlsSheet) org.girlsSheet = girlsSheet;
        await org.save();
        await refreshDynamicOrgTargets();
        invalidateRosterCache(org.spreadsheetId);
        const [totalBoys, totalGirls] = await Promise.all([
            countRosterNames(org.spreadsheetId, org.boysSheet),
            countRosterNames(org.spreadsheetId, org.girlsSheet),
        ]);
        return res.json({ status: 'success', organization: { id: String(org._id), name: org.name, boysSheet: org.boysSheet, girlsSheet: org.girlsSheet }, totalBoys, totalGirls, totalStudents: totalBoys + totalGirls });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.patch('/api/organizations/:id', requireAuth, requirePermission('manage_organisations'), async (req, res) => {
    if (!DB_ENABLED || !OrganizationModel) return res.status(503).json({ status: 'error', message: 'Organizations require MongoDB.' });
    const { name } = req.body;
    try {
        const org = await OrganizationModel.findById(req.params.id);
        if (!org) return res.status(404).json({ status: 'error', message: 'Organization not found' });
        if (typeof name === 'string' && name.trim()) org.name = name.trim();
        await org.save();
        await refreshDynamicOrgTargets();
        return res.json({ status: 'success', organization: { id: String(org._id), name: org.name } });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.delete('/api/organizations/:id', requireAuth, requirePermission('manage_organisations'), async (req, res) => {
    if (!DB_ENABLED || !OrganizationModel) return res.status(503).json({ status: 'error', message: 'Organizations require MongoDB.' });
    try {
        const org = await OrganizationModel.findById(req.params.id);
        if (!org) return res.status(404).json({ status: 'error', message: 'Organization not found' });
        if (org.builtIn) return res.status(400).json({ status: 'error', message: 'Built-in organizations cannot be deleted.' });
        await OrganizationModel.deleteOne({ _id: org._id });
        await refreshDynamicOrgTargets();
        return res.json({ status: 'success' });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.get('/api/roster', requireAuth, async (req, res) => {
    const { sheet } = req.query;
    try {
        const orgCtx = getActiveOrgContext(req);
        const target = orgCtx.spreadsheetId
            ? getSpreadsheetTargets().find((t) => t.spreadsheetId === orgCtx.spreadsheetId && t.sheets.some((s) => s.name === sheet))
            : getTargetForSheet(sheet);
        if (!sheet || !target) {
            return res.status(400).json({ status: 'error', message: 'Invalid sheet name for the selected organisation' });
        }
        const range = `${sheet}!B${ROW_START}:B${ROW_END}`;
        const response = await sheetsService.spreadsheets.values.get({
            spreadsheetId: target.spreadsheetId,
            range,
        });
        const rows = response.data.values || [];
        const names = rows
            .map((r) => (r[0] || '').toString().trim())
            .filter((n) => n !== '');
        return res.json({ status: 'success', names });
    } catch (err) {
        console.error('Roster fetch error:', err);
        return res.status(500).json({ status: 'error', message: 'Failed to fetch roster' });
    }
});

async function addStudentToSheet(sheetName, name, spreadsheetId = null) {
    const targets = spreadsheetId
        ? getSpreadsheetTargets().filter((target) => target.spreadsheetId === spreadsheetId)
        : getSpreadsheetTargets().filter((target) => target.sheets.some((sheet) => sheet.name === sheetName));

    await Promise.all(targets.map(async (target) => {
        const range = `${sheetName}!B${ROW_START}:B${ROW_END}`;
        const response = await sheetsService.spreadsheets.values.get({
            spreadsheetId: target.spreadsheetId,
            range,
        });
        const rows = response.data.values || [];

        const names = rows
            .map((r) => (r[0] || '').toString().trim())
            .filter((n) => n !== '');

        if (!names.includes(name)) {
            names.push(name);
        }

        names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

        const maxSlots = ROW_END - ROW_START + 1;
        if (names.length > maxSlots) {
            throw new Error(`Sheet roster is full (max ${maxSlots} students).`);
        }

        const values = [];
        for (let i = 0; i < maxSlots; i++) {
            values.push([names[i] || '']);
        }

        await sheetsService.spreadsheets.values.update({
            spreadsheetId: target.spreadsheetId,
            range,
            valueInputOption: 'USER_ENTERED',
            resource: { values },
        });
    }));
    invalidateRosterCache();
}

app.post('/api/students/add', requireAuth, requirePermission('add_students'), async (req, res) => {
    const { studentId, name, sheet } = req.body;
    const orgCtx = getActiveOrgContext(req);
    if (!studentId || !name) {
        return res.status(400).json({ status: 'error', message: 'studentId and name are required' });
    }

    const trimmedId = studentId.trim();
    const trimmedName = name.trim();
    if (!trimmedId || !trimmedName) {
        return res.status(400).json({ status: 'error', message: 'Valid studentId and name are required' });
    }

    const validSheets = getAvailableSheetNames();
    const targetSheet = (sheet || '').trim();
    if (!validSheets.includes(targetSheet)) {
        return res.status(400).json({ status: 'error', message: `sheet must be one of: ${validSheets.join(', ')}` });
    }

    try {
        await rosterCollection.updateOne(
            { _id: trimmedId },
            {
                $set: { name: trimmedName, sheet: targetSheet, updatedAt: new Date() },
                $setOnInsert: { createdAt: new Date() },
            },
            { upsert: true }
        );

        await attendanceCollection.updateOne(
            attendanceFilter(trimmedId, orgCtx.spreadsheetId),
            {
                $setOnInsert: {
                    studentId: trimmedId,
                    spreadsheetId: attendanceScope(orgCtx.spreadsheetId),
                    attendanceHistory: [],
                    createdAt: new Date(),
                },
                $set: { name: trimmedName },
            },
            { upsert: true }
        );

        await addStudentToSheet(targetSheet, trimmedName, orgCtx.spreadsheetId);

        return res.json({ status: 'success', studentId: trimmedId, name: trimmedName, sheet: targetSheet });
    } catch (err) {
        console.error('Student registration error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Failed to register student' });
    }
});

// ─── STUDENT PROFILES, SCHOOL ID & FACIAL RECOGNITION ───────────────────────
// Facial Recognition is a backup attendance method on top of the unchanged QR
// workflow. Recognition always resolves to Student ID/LRN, never a name, and
// never uses the School ID image (verification only) for matching.

const idImageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024 } });
const faceImageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 10 } });

function bufferToDataUri(file) {
    if (!file) return null;
    return `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
}

async function getOrCreateStudentProfile(orgId, studentId, fullName) {
    let profile = await StudentProfileModel.findOne({ orgId, studentId });
    if (!profile) {
        profile = await StudentProfileModel.create({ orgId, studentId, fullName: fullName || studentId, enrollmentStatus: 'not_enrolled' });
    }
    return profile;
}

// List every student in the active org merged with profile/enrollment info.
app.get('/api/students/profiles', requireAuth, async (req, res) => {
    if (!DB_ENABLED || !StudentProfileModel) return res.status(503).json({ status: 'error', message: 'Requires MongoDB.' });
    try {
        const orgCtx = getActiveOrgContext(req);
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        await loadRosterIntoCache(orgCtx.spreadsheetId);
        const cacheKey = orgCtx.spreadsheetId || 'ALL';
        const roster = [...(rosterCache[cacheKey] ? rosterCache[cacheKey].data.values() : [])];
        const profiles = await StudentProfileModel.find({ orgId }).lean();
        const profileMap = new Map(profiles.map((p) => [p.studentId.toLowerCase(), p]));
        const merged = roster.map((s) => {
            const p = profileMap.get(s.studentName.toLowerCase());
            return {
                studentId: s.studentName,
                fullName: s.studentName,
                sheet: s.sheetName,
                section: p?.section || null,
                gender: p?.gender || null,
                hasSchoolId: !!p?.schoolIdImage,
                enrollmentStatus: p?.enrollmentStatus || 'not_enrolled',
                dateEnrolled: p?.dateEnrolled || null,
                lastUpdated: p?.lastUpdated || null,
            };
        });
        return res.json({ status: 'success', students: merged, canManageIds: hasPermission(req, 'manage_facial_recognition') });
    } catch (err) {
        console.error('students/profiles error:', err);
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.get('/api/students/:studentId/profile', requireAuth, async (req, res) => {
    if (!DB_ENABLED || !StudentProfileModel) return res.status(503).json({ status: 'error', message: 'Requires MongoDB.' });
    try {
        const orgCtx = getActiveOrgContext(req);
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        const sheetEntry = await findStudentInSheets(req.params.studentId, orgCtx.spreadsheetId);
        if (!sheetEntry || sheetEntry.ambiguous) return res.status(404).json({ status: 'error', message: 'Student not found' });
        const profile = await StudentProfileModel.findOne({ orgId, studentId: sheetEntry.studentId }).lean();
        const history = await findAttendanceRecord(sheetEntry.studentId, orgCtx.spreadsheetId, orgCtx.environment);
        return res.json({
            status: 'success',
            profile: {
                studentId: sheetEntry.studentId,
                fullName: sheetEntry.studentName,
                section: profile?.section || null,
                gender: profile?.gender || null,
                hasSchoolId: !!profile?.schoolIdImage,
                schoolIdNote: profile?.schoolIdImage ? null : 'No School ID Uploaded',
                enrollmentStatus: profile?.enrollmentStatus || 'not_enrolled',
                dateEnrolled: profile?.dateEnrolled || null,
                lastUpdated: profile?.lastUpdated || null,
            },
            attendanceHistory: history ? (history.attendanceHistory || []) : [],
            canManageIds: hasPermission(req, 'manage_facial_recognition'),
        });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.patch('/api/students/:studentId/profile', requireAuth, requirePermission('modify_students'), async (req, res) => {
    if (!DB_ENABLED || !StudentProfileModel) {
        return res.status(503).json({ status: 'error', message: 'Student profiles require MongoDB.' });
    }
    const genderValue = typeof req.body?.gender === 'string' ? req.body.gender.trim() : '';
    const allowedGenders = new Set(['', 'Male', 'Female', 'Other']);
    if (!allowedGenders.has(genderValue)) {
        return res.status(400).json({ status: 'error', message: 'gender must be Male, Female, Other, or empty.' });
    }
    try {
        const orgCtx = getActiveOrgContext(req);
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        const sheetEntry = await findStudentInSheets(req.params.studentId, orgCtx.spreadsheetId);
        if (!sheetEntry || sheetEntry.ambiguous) {
            return res.status(404).json({ status: 'error', message: 'Student not found.' });
        }
        await StudentProfileModel.updateOne(
            { orgId, studentId: sheetEntry.studentId },
            {
                $set: {
                    gender: genderValue || null,
                    fullName: sheetEntry.studentName,
                    lastUpdated: new Date(),
                    updatedBy: req.admin.username,
                },
                $setOnInsert: { orgId, studentId: sheetEntry.studentId, enrollmentStatus: 'not_enrolled' },
            },
            { upsert: true },
        );
        return res.json({ status: 'success', studentId: sheetEntry.studentId, gender: genderValue || null });
    } catch (err) {
        console.error('student profile update error:', err);
        return res.status(500).json({ status: 'error', message: 'Could not update student profile.' });
    }
});

// ── School ID management (cruz/comia/lorzano only) ──
app.post('/api/students/:studentId/school-id', requireAuth, requireIdAdmin, idImageUpload.single('image'), async (req, res) => {
    if (!DB_ENABLED || !StudentProfileModel) return res.status(503).json({ status: 'error', message: 'Requires MongoDB.' });
    if (!req.file) return res.status(400).json({ status: 'error', message: 'image file is required' });
    try {
        const orgCtx = getActiveOrgContext(req);
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        const sheetEntry = await findStudentInSheets(req.params.studentId, orgCtx.spreadsheetId);
        if (!sheetEntry || sheetEntry.ambiguous) return res.status(404).json({ status: 'error', message: 'Student not found' });
        const profile = await getOrCreateStudentProfile(orgId, sheetEntry.studentId, sheetEntry.studentName);
        profile.schoolIdImage = bufferToDataUri(req.file);
        profile.lastUpdated = new Date();
        profile.updatedBy = req.admin.username;
        await profile.save();
        return res.json({ status: 'success', message: 'School ID uploaded.' });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.get('/api/students/:studentId/school-id', requireAuth, async (req, res) => {
    if (!DB_ENABLED || !StudentProfileModel) return res.status(503).json({ status: 'error', message: 'Requires MongoDB.' });
    try {
        const orgCtx = getActiveOrgContext(req);
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        const profile = await StudentProfileModel.findOne({ orgId, studentId: req.params.studentId }).lean();
        if (!profile || !profile.schoolIdImage) return res.status(404).json({ status: 'error', message: 'No School ID Uploaded' });
        const matches = profile.schoolIdImage.match(/^data:(.+);base64,(.+)$/);
        if (!matches) return res.status(500).json({ status: 'error', message: 'Corrupt image data' });
        if (req.query.download === '1') {
            res.setHeader('Content-Disposition', `attachment; filename="${req.params.studentId}-school-id.jpg"`);
        }
        res.setHeader('Content-Type', matches[1]);
        return res.send(Buffer.from(matches[2], 'base64'));
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.delete('/api/students/:studentId/school-id', requireAuth, requireIdAdmin, async (req, res) => {
    if (!DB_ENABLED || !StudentProfileModel) return res.status(503).json({ status: 'error', message: 'Requires MongoDB.' });
    try {
        const orgCtx = getActiveOrgContext(req);
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        await StudentProfileModel.updateOne({ orgId, studentId: req.params.studentId }, { $set: { schoolIdImage: null, lastUpdated: new Date(), updatedBy: req.admin.username } });
        return res.json({ status: 'success' });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

// ── Facial recognition enrollment (cruz/comia/lorzano only) ──
// The server computes InsightFace embeddings from the uploaded images. The
// browser never gets to choose an identity or submit an arbitrary vector.
const MIN_ENROLLMENT_SAMPLES = 3;
const FACE_DESCRIPTOR_LENGTH = 512;

function faceEnrollmentGuidance(reason) {
    const guidance = {
        no_face: 'No face detected. Center your face in the camera.',
        multiple_faces: 'Multiple faces detected. Only one person may be in the frame.',
        too_close: 'Too close. Move the camera back slightly.',
        too_far: 'Too far away. Move closer to the camera.',
        face_not_frontal: 'Face upright required. Look directly at the camera.',
        landmarks_not_visible: 'Adjust position so both eyes, nose, and mouth are visible.',
        face_shape_invalid: 'Adjust position so your face is upright and fully visible.',
        face_bounds_missing: 'Adjust position so your entire face is inside the frame.',
        face_bounds_invalid: 'Adjust position so your face is fully inside the frame.',
        face_not_usable: 'Adjust position and lighting, then hold still.',
    };
    return guidance[reason] || 'Adjust position and capture a well-lit, forward-facing sample.';
}

app.post('/api/facial/enroll', requireAuth, requireIdAdmin, faceImageUpload.array('images', 10), async (req, res) => {
    if (!DB_ENABLED || !FacialProfileModel) return res.status(503).json({ status: 'error', message: 'Requires MongoDB.' });
    const { studentId } = req.body;
    if (!studentId) return res.status(400).json({ status: 'error', message: 'studentId is required' });
    const files = req.files || [];
    if (files.length < MIN_ENROLLMENT_SAMPLES) {
        return res.status(400).json({ status: 'error', message: `At least ${MIN_ENROLLMENT_SAMPLES} clear face samples are required (got ${files.length}).` });
    }
    try {
        if (!(await ensureInsightFaceModels())) {
            return res.status(503).json({ status: 'error', message: 'InsightFace models are unavailable. QR scanning is still available.' });
        }
        const orgCtx = getActiveOrgContext(req);
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        const sheetEntry = await findStudentInSheets(studentId, orgCtx.spreadsheetId);
        if (!sheetEntry || sheetEntry.ambiguous) return res.status(404).json({ status: 'error', message: 'Student not found — select an exact Student ID/LRN.' });

        const parsedDescriptors = [];
        const normalizedImages = [];
        let rejectedImages = 0;
        const feedback = [];
        for (const file of files) {
            try {
                const oriented = await detectFacesWithOrientation(file.buffer, { minScore: 0.70 });
                const detected = oriented.selected;
                if (!detected) {
                    rejectedImages++;
                    feedback.push(faceEnrollmentGuidance(oriented.reason));
                    continue;
                }
                const embedding = await extractEmbedding(oriented.buffer, detected.landmarks);
                if (embedding && embedding.length === FACE_DESCRIPTOR_LENGTH) {
                    parsedDescriptors.push(Array.from(embedding));
                    normalizedImages.push(oriented.buffer);
                } else {
                    rejectedImages++;
                    feedback.push('Face landmarks were not usable. Adjust position and try again.');
                }
            } catch (_) {
                rejectedImages++;
                feedback.push('Frame could not be processed. Hold still and try again.');
            }
        }
        if (parsedDescriptors.length < MIN_ENROLLMENT_SAMPLES) {
            return res.status(422).json({
                status: 'error',
                message: `Only ${parsedDescriptors.length} clear face sample(s) were usable. ${feedback[0] || faceEnrollmentGuidance('face_not_usable')}`,
                rejectedImages,
                feedback: [...new Set(feedback)].slice(0, 4),
            });
        }

        // Reject enrollment samples that are near-duplicates of an *already
        // enrolled different student* — catches obvious mix-ups (wrong ID
        // selected) before they can ever cause a false-positive scan later.
        const others = await FacialProfileModel.find({ orgId, studentId: { $ne: sheetEntry.studentId } }).lean();
        for (const other of others) {
            const otherDescriptors = other.descriptors || (other.descriptor ? [other.descriptor] : []);
            for (const otherDesc of otherDescriptors) {
                for (const newDesc of parsedDescriptors) {
                    if (cosineSimilarity(otherDesc, newDesc) >= FACE_MATCH_THRESHOLD_SERVER) {
                        return res.status(409).json({
                            status: 'error',
                            message: `These face samples look too similar to already-enrolled student "${other.studentId}". Double-check you selected the correct Student ID/LRN.`,
                        });
                    }
                }
            }
        }

        const images = normalizedImages.map(bufferToDataUri);
        await FacialProfileModel.updateOne(
            { orgId, studentId: sheetEntry.studentId },
            { $set: { studentName: sheetEntry.studentName, descriptors: parsedDescriptors, images, updatedAt: new Date(), enrolledBy: req.admin.username } },
            { upsert: true }
        );
        const profile = await getOrCreateStudentProfile(orgId, sheetEntry.studentId, sheetEntry.studentName);
        profile.enrollmentStatus = 'enrolled';
        profile.dateEnrolled = profile.dateEnrolled || new Date();
        profile.lastUpdated = new Date();
        profile.updatedBy = req.admin.username;
        await profile.save();

        facialEmbeddingCache.delete(orgId);
        return res.json({ status: 'success', studentId: sheetEntry.studentId, sampleCount: parsedDescriptors.length, rejectedImages, message: 'InsightFace profile saved.' });
    } catch (err) {
        console.error('facial/enroll error:', err);
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.delete('/api/facial/:studentId', requireAuth, requireIdAdmin, async (req, res) => {
    if (!DB_ENABLED || !FacialProfileModel) return res.status(503).json({ status: 'error', message: 'Requires MongoDB.' });
    try {
        const orgCtx = getActiveOrgContext(req);
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        await FacialProfileModel.deleteOne({ orgId, studentId: req.params.studentId });
        await StudentProfileModel.updateOne({ orgId, studentId: req.params.studentId }, { $set: { enrollmentStatus: 'not_enrolled', dateEnrolled: null, lastUpdated: new Date(), updatedBy: req.admin.username } });
        facialEmbeddingCache.delete(orgId);
        return res.json({ status: 'success' });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

// In-memory cache of enrolled embeddings per org, refreshed on enrollment
// change or after a short TTL — avoids hitting Mongo on every scanner frame.
const facialEmbeddingCache = new Map(); // orgId -> { data, loadedAt }
const FACIAL_CACHE_TTL_MS = 60 * 1000;

app.get('/api/facial/embeddings', requireAuth, async (req, res) => {
    if (!DB_ENABLED || !FacialProfileModel) return res.json({ status: 'success', embeddings: [] });
    try {
        const orgCtx = getActiveOrgContext(req);
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        const cached = facialEmbeddingCache.get(orgId);
        if (cached && (Date.now() - cached.loadedAt) < FACIAL_CACHE_TTL_MS) {
            return res.json({ status: 'success', embeddings: cached.data });
        }
        const profiles = await FacialProfileModel.find({ orgId }).lean();
        const embeddings = profiles.map((p) => ({
            studentId: p.studentId,
            descriptors: p.descriptors && p.descriptors.length ? p.descriptors : (p.descriptor ? [p.descriptor] : []),
        })).filter((p) => p.descriptors.length > 0);
        facialEmbeddingCache.set(orgId, { data: embeddings, loadedAt: Date.now() });
        return res.json({ status: 'success', embeddings });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

// Face frames are processed on the server. The response contains a short-lived
// one-use token; the browser cannot choose a Student ID and submit it directly
// as a face attendance event.
app.post('/api/facial/recognize', requireScannerOrAdminAuth, faceImageUpload.single('frame'), async (req, res) => {
    const orgCtx = getActiveOrgContext(req);
    if (req.admin?.tokenType !== 'scanner') {
        const settings = await getOrganizationSettings(orgCtx.orgId, orgCtx.environment);
        if (settings.attendance?.adminScannerEnabled !== true) {
            return res.status(403).json({ status: 'admin_scanner_disabled', message: 'The scanner inside Admin is disabled. Enable it in Settings > Attendance.' });
        }
    }
    const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
    const now = Date.now();
    for (const [key, value] of faceRecognitionTokens) {
        if (value.expiresAt <= now || value.used) faceRecognitionTokens.delete(key);
    }
    if (!req.file) return res.status(400).json({ status: 'error', message: 'A camera frame is required.' });
    if (!(await ensureInsightFaceModels())) {
        return res.status(503).json({ status: 'unavailable', message: 'Face recognition is temporarily unavailable. QR scanning remains available.' });
    }
    if (!FacialProfileModel) {
        return res.status(503).json({ status: 'unavailable', message: 'Face profiles are unavailable. QR scanning remains available.' });
    }
    try {
        const oriented = await detectFacesWithOrientation(req.file.buffer, { minScore: 0.70 });
        const detections = oriented.detections || [];
        const detected = oriented.selected;
        const detectionScore = detected
            ? detected.score
            : (detections.length ? Math.max(...detections.map((d) => d.score)) : 0);
        const faceCount = detections.length;
        const logBase = { orgId, timestamp: new Date(), detectionScore, faceCount, orientation: oriented.orientation };
        if (!detected) {
            await faceRecognitionLogCollection.insertOne({
                ...logBase,
                result: faceCount === 0 ? 'no_face' : (oriented.reason || 'face_not_usable'),
            });
            if (faceCount === 0) {
                return res.json({ status: 'no_face', message: 'No face detected.', detectionScore, faceCount: 0 });
            }
            const message = faceCount > 1
                ? 'Multiple faces detected. Show only one face.'
                : faceEnrollmentGuidance(oriented.reason);
            return res.json({ status: 'not_recognized', message, detectionScore, faceCount });
        }
        const pose = detected.pose || isFrontalFace(detected.landmarks);
        const embedding = await extractEmbedding(oriented.buffer, detected.landmarks);
        const profiles = await FacialProfileModel.find({ orgId }).lean();
        const enrolled = profiles.map((p) => ({
            studentId: p.studentId,
            descriptors: p.descriptors && p.descriptors.length ? p.descriptors : (p.descriptor ? [p.descriptor] : []),
        })).filter((p) => p.descriptors.length);
        const match = matchEmbedding(embedding, enrolled, {
            threshold: FACE_MATCH_THRESHOLD_SERVER,
            margin: FACE_MATCH_MARGIN_SERVER,
        });
        const similarity = match ? match.similarity : null;
        const margin = match ? match.margin : null;
        const audit = { ...logBase, result: match ? 'matched' : 'not_recognized', similarity, margin, threshold: FACE_MATCH_THRESHOLD_SERVER, requiredMargin: FACE_MATCH_MARGIN_SERVER, studentId: match ? match.studentId : null };
        await faceRecognitionLogCollection.insertOne(audit);
        if (!match) {
            return res.json({ status: 'not_recognized', message: 'Face Not Recognized', detectionScore, faceCount: 1, similarity, margin, threshold: FACE_MATCH_THRESHOLD_SERVER });
        }
        const token = crypto.randomBytes(24).toString('hex');
        faceRecognitionTokens.set(token, {
            orgId,
            studentId: match.studentId,
            similarity: match.similarity,
            margin: match.margin,
            expiresAt: Date.now() + 15000,
            used: false,
        });
        return res.json({
            status: 'recognized',
            recognitionToken: token,
            studentId: match.studentId,
            confidence: Number(match.similarity.toFixed(4)),
            margin: Number(match.margin.toFixed(4)),
            detectionScore: Number(detectionScore.toFixed(4)),
            threshold: FACE_MATCH_THRESHOLD_SERVER,
        });
    } catch (err) {
        console.error('facial/recognize error:', err);
        await faceRecognitionLogCollection.insertOne({ orgId, timestamp: new Date(), result: 'error', error: err.message }).catch(() => {});
        return res.status(500).json({ status: 'error', message: 'Face recognition failed for this frame.' });
    }
});

app.post('/api/scan', requireScannerOrAdminAuth, requirePermission('modify_attendance'), async (req, res) => {
    if (!DB_ENABLED || !dbReady) {
        return res.status(503).json({
            status: 'service_unavailable',
            message: 'Attendance database is temporarily unavailable. No attendance was recorded; please try again shortly.',
        });
    }
    const { studentId, mark, method, recognitionToken } = req.body;
    const scanMethod = (method === 'Face Recognition') ? 'Face Recognition' : 'QR Code';
    if (scanMethod === 'QR Code' && isManilaSaturday()) {
        return res.status(403).json({
            status: 'qr_disabled_saturday',
            message: 'QR attendance scanning is unavailable on Saturdays.',
        });
    }
    if (!studentId) {
        return res.status(400).json({ status: 'error', message: 'No ID provided' });
    }

    const trimmedId = studentId.trim();
    if (!trimmedId) {
        return res.status(400).json({ status: 'error', message: 'Invalid ID' });
    }

    const computedMark = typeof mark === 'string' && mark.trim() !== ''
        ? mark.trim().toUpperCase()
        : attendanceMarkFromTime();

    if (!ALLOWED_MARKS.includes(computedMark)) {
        return res.status(400).json({ status: 'error', message: 'Invalid attendance mark' });
    }

    const today = getTodayDateString();       // ISO calendar date in Manila, used as the MongoDB key
    const todaySheet = getTodaySheetLabel();   // "22"     — for Sheets column lookup
    const displayTime = getDisplayTime();
    const orgCtx = getActiveOrgContext(req);
    const scanSettings = await getOrganizationSettings(orgCtx.orgId, orgCtx.environment);
    const section36 = {
        ...getDefaultSection36Settings(),
        ...(scanSettings?.section36 || {}),
    };
    const attendanceSettings = scanSettings?.attendance || DEFAULT_SETTINGS.attendance;

    if (req.admin?.tokenType !== 'scanner' && attendanceSettings.adminScannerEnabled !== true) {
        return res.status(403).json({ status: 'admin_scanner_disabled', message: 'The scanner inside Admin is disabled. Enable it in Settings > Attendance.' });
    }

    if (section36.trainingPeriodRestrictions
        && !isWithinTrainingWindow(new Date(), attendanceSettings.startTime, attendanceSettings.endTime)) {
        return res.status(403).json({
            status: 'training_window_restricted',
            message: `Attendance scans are available from ${formatTimeLabel(attendanceSettings.startTime)} until ${formatTimeLabel(attendanceSettings.endTime)} Manila time (the end time is exclusive).`,
        });
    }

    try {
        // A QR payload is directly tied to the roster identity, so its
        // identity confidence is deterministic rather than model-derived.
        let recognitionConfidence = scanMethod === 'QR Code' ? 1 : null;
        if (scanMethod === 'Face Recognition') {
            const tokenRecord = recognitionToken && faceRecognitionTokens.get(recognitionToken);
            const currentOrgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
            if (!tokenRecord || tokenRecord.used || tokenRecord.expiresAt <= Date.now()
                || tokenRecord.orgId !== currentOrgId || tokenRecord.studentId !== trimmedId
                || tokenRecord.similarity < FACE_MATCH_THRESHOLD_SERVER
                || tokenRecord.margin < FACE_MATCH_MARGIN_SERVER) {
                return res.status(403).json({ status: 'face_not_recognized', message: 'Face Not Recognized' });
            }
            tokenRecord.used = true;
            recognitionConfidence = tokenRecord.similarity;
        }
        // 1. Fast student lookup from in-memory cache (no API call after first load)
        const sheetEntry = await findStudentInSheets(trimmedId, orgCtx.spreadsheetId);
        if (!sheetEntry) {
            // Fire-and-forget log; don't await
            Promise.all([
                scanLogCollection.insertOne({ studentId: trimmedId, name: null, statusText: 'Not Found', date: today, timestamp: new Date() }),
                appendScanLogSheet({ date: getScanLogDateString(), studentId: trimmedId, name: '', timeIn: getDisplayTime() }, orgCtx.spreadsheetId),
            ]).catch(() => {});
            return res.json({ status: 'not_found' });
        }
        if (sheetEntry.ambiguous) {
            return res.json({ status: 'ambiguous', input: trimmedId, candidates: sheetEntry.candidates });
        }

        const studentName = sheetEntry.studentName || trimmedId;
        const timestamp = getTimestamp();
        const attendanceStatus = statusTextFromMark(computedMark);

        // 2. Check both stores, but let the live Sheets cell decide the
        // current attendance mark whenever Sheets is reachable.
        const existingDoc = await findAttendanceRecord(sheetEntry.studentId, sheetEntry.spreadsheetId, orgCtx.environment);
        const mongoEntry = existingDoc && existingDoc.attendanceHistory
            ? existingDoc.attendanceHistory.find((e) => e.date === today) : null;
        let sheetMark = null;
        let sheetSyncStatus = 'unavailable';
        try {
            sheetMark = await getAttendanceCell(
                sheetEntry.sheetName,
                sheetEntry.rowNumber,
                todaySheet,
                sheetEntry.spreadsheetId,
            );
            sheetSyncStatus = 'verified';
        } catch (err) {
            console.error(`Attendance Sheets check failed for ${studentName}:`, err.message);
        }
        let existingEntry = null;
        if (sheetSyncStatus === 'verified') {
            const validSheetMark = ALLOWED_MARKS.includes(sheetMark) ? sheetMark : null;
            if (mongoEntry && mongoEntry.mark !== validSheetMark) {
                if (validSheetMark) {
                    await updateAttendanceMarkFromSheet(
                        sheetEntry.studentId, sheetEntry.spreadsheetId, today, today, validSheetMark, orgCtx.environment,
                    );
                } else {
                    await clearAttendanceDateFromSystem(
                        sheetEntry.studentId, sheetEntry.spreadsheetId, today, orgCtx.environment,
                    );
                }
            } else if (mongoEntry) {
                await updateAttendanceSheetSync(sheetEntry.studentId, sheetEntry.spreadsheetId, 'verified', new Date(), orgCtx.environment);
            } else if (validSheetMark) {
                await recordAttendanceInSystem({
                    studentId: sheetEntry.studentId,
                    studentName,
                    spreadsheetId: sheetEntry.spreadsheetId,
                    orgId: orgCtx.orgId,
                    environment: orgCtx.environment,
                    date: today,
                    mark: validSheetMark,
                    method: 'Google Sheets Reconciliation',
                    source: 'Google Sheets',
                    sheetSyncStatus: 'verified',
                });
            }
            existingEntry = validSheetMark
                ? { ...(mongoEntry || {}), mark: validSheetMark }
                : null;
        } else {
            existingEntry = mongoEntry && ALLOWED_MARKS.includes(mongoEntry.mark) ? mongoEntry : null;
        }

        // Automatic system override: a student auto-marked Absent earlier who then
        // scans later in the day is promoted to Late instead of staying a duplicate.
        if (existingEntry && existingEntry.mark === 'X') {
            const overrideMark = 'L';
            const overrideStatus = statusTextFromMark(overrideMark);
            await recordAttendanceInSystem({
                studentId: sheetEntry.studentId,
                studentName,
                spreadsheetId: sheetEntry.spreadsheetId,
                orgId: orgCtx.orgId,
                environment: orgCtx.environment,
                date: today,
                mark: overrideMark,
                timeIn: displayTime,
                method: scanMethod,
                source: 'Attendance Scan',
                sheetSyncStatus: 'pending',
            });
            try {
                await ensureAttendanceSheetMark(sheetEntry, todaySheet, overrideMark);
                sheetSyncStatus = 'verified';
            } catch (err) {
                sheetSyncStatus = 'failed';
                console.error(`Attendance Sheets override sync failed for ${studentName}:`, err.message);
            }
            await updateAttendanceSheetSync(sheetEntry.studentId, sheetEntry.spreadsheetId, sheetSyncStatus, new Date(), orgCtx.environment);

            const overrideRecord = {
                studentId: sheetEntry.studentId, studentName, sheet: sheetEntry.sheetName,
                moderator: 'Automatic System Override', oldMark: 'X', newMark: overrideMark,
                oldStatus: 'Absent', newStatus: overrideStatus,
                reason: 'Student scanned in after being auto-marked absent', timeIn: displayTime,
                date: today, timestamp: new Date(), automated: true,
                orgId: orgCtx.orgId || null,
                orgName: orgCtx.orgName || null,
                environment: orgCtx.environment,
            };
            await overrideLogCollection.insertOne(overrideRecord);
            await appendOverrideLogSheet({
                spreadsheetId: sheetEntry.spreadsheetId, studentName, studentId: sheetEntry.studentId,
                previousStatus: 'Absent', newStatus: overrideStatus,
                originalTimestamp: 'Auto-marked at 7:31 AM cutoff', overrideTimestamp: overrideRecord.timestamp,
                administrator: 'Automatic System Override', reason: overrideRecord.reason,
                method: scanMethod, orgName: orgCtx.orgName,
            });

            Promise.all([
                scanLogCollection.insertOne({
                    studentId: sheetEntry.studentId, name: studentName, sheet: sheetEntry.sheetName,
                    rowNumber: sheetEntry.rowNumber, mark: overrideMark, statusText: overrideStatus,
                    date: today, timestamp: new Date(), formattedTimestamp: timestamp,
                    method: scanMethod, confidence: recognitionConfidence,
                }),
                appendScanLogSheet({ date: getScanLogDateString(), studentId: sheetEntry.studentId, name: studentName, timeIn: displayTime }, sheetEntry.spreadsheetId),
            ]).catch((err) => console.error('Post-override-scan log error:', err));

            sendDiscordNotification({
                title: '🔄 Automatic Attendance Override',
                mark: overrideMark,
                studentName, studentId: sheetEntry.studentId,
                scanTime: `${today} ${displayTime}`,
                attendanceStatus: `Absent → Late (scanned in after cutoff)`,
                extraFields: [
                    { name: 'Administrator', value: 'Automatic System Override', inline: true },
                    { name: 'Attendance Method', value: scanMethod, inline: true },
                ],
                spreadsheetId: sheetEntry.spreadsheetId, orgName: orgCtx.orgName,
                orgId: orgCtx.orgId, environment: orgCtx.environment,
            }).catch(() => {});
            queueDailyAttendanceSummary({
                spreadsheetId: sheetEntry.spreadsheetId,
                orgName: orgCtx.orgName,
                orgId: orgCtx.orgId,
                environment: orgCtx.environment,
            });

            return res.json({
                status: 'overridden', name: studentName, time: displayTime, sheet: sheetEntry.sheetName,
                mark: overrideMark, attendanceStatus: overrideStatus, previousMark: 'X', method: scanMethod, confidence: recognitionConfidence, sheetSyncStatus,
            });
        }

        if (existingEntry) {
            if (isCheckoutEnabledForOrg(orgCtx) && (existingEntry.mark === '/' || existingEntry.mark === 'L')) {
                const checkoutResult = await applyCheckOutOnly({
                    studentName,
                    spreadsheetId: sheetEntry.spreadsheetId,
                    timeOut: displayTime,
                    source: 'Second Scan Time Out',
                });
                if (checkoutResult.status === 'success') {
                    sendDiscordNotification({
                        title: 'Student Time Out',
                        studentName,
                        studentId: sheetEntry.studentId,
                        scanTime: `${today} ${displayTime}`,
                        attendanceStatus: 'Time Out',
                        extraFields: [
                            { name: 'Attendance Method', value: scanMethod, inline: true },
                        ],
                        spreadsheetId: sheetEntry.spreadsheetId,
                        orgName: orgCtx.orgName,
                        orgId: orgCtx.orgId,
                        environment: orgCtx.environment,
                    }).catch(() => {});
                    return res.json({
                        status: 'checked_out',
                        name: studentName,
                        studentId: sheetEntry.studentId,
                        time: displayTime,
                        timeOut: checkoutResult.timeOut,
                        sheet: sheetEntry.sheetName,
                        attendanceStatus: 'Time Out',
                        method: scanMethod,
                        confidence: recognitionConfidence,
                        sheetSyncStatus: 'verified',
                    });
                }
            }
            return res.json({ status: 'duplicate', name: studentName, studentId: sheetEntry.studentId, time: displayTime, sheet: sheetEntry.sheetName, mark: existingEntry.mark, attendanceStatus: statusTextFromMark(existingEntry.mark), method: scanMethod, confidence: recognitionConfidence, sheetSyncStatus });
        }

        // Save to MongoDB first. A Sheets outage must not lose the attendance
        // event from the system; the verified sync status tells the UI whether
        // the external sheet was also updated.
        await recordAttendanceInSystem({
            studentId: sheetEntry.studentId,
            studentName,
            spreadsheetId: sheetEntry.spreadsheetId,
            orgId: orgCtx.orgId,
            environment: orgCtx.environment,
            date: today,
            mark: computedMark,
            timeIn: displayTime,
            method: scanMethod,
            source: 'Attendance Scan',
            sheetSyncStatus: 'pending',
        });
        try {
            await ensureAttendanceSheetMark(sheetEntry, todaySheet, computedMark);
            sheetSyncStatus = 'verified';
        } catch (err) {
            sheetSyncStatus = 'failed';
            console.error(`Attendance Sheets sync failed for ${studentName}:`, err.message);
        }
        await updateAttendanceSheetSync(sheetEntry.studentId, sheetEntry.spreadsheetId, sheetSyncStatus, new Date(), orgCtx.environment);

        // Secondary logs do not block the attendance result.
        Promise.all([
            scanLogCollection.insertOne({
                studentId: sheetEntry.studentId, name: studentName, sheet: sheetEntry.sheetName,
                rowNumber: sheetEntry.rowNumber, mark: computedMark, statusText: attendanceStatus,
                date: today, timestamp: new Date(), formattedTimestamp: timestamp,
                method: scanMethod, actionType: scanMethod,
                scannerDeviceId: String(req.headers['x-scanner-device-id'] || '').slice(0, 100) || null,
                spreadsheetId: sheetEntry.spreadsheetId, orgId: orgCtx.orgId || null, environment: orgCtx.environment,
                fuzzyMatched: !!sheetEntry.fuzzyMatched,
            }),
            appendScanLogSheet({ date: getScanLogDateString(), studentId: sheetEntry.studentId, name: studentName, timeIn: displayTime }, sheetEntry.spreadsheetId),
        ]).catch((err) => console.error('Post-scan log error:', err));

        sendDiscordNotification({
            mark: computedMark,
            studentName,
            studentId: sheetEntry.studentId,
            scanTime: `${today} ${displayTime}`,
            attendanceStatus,
            extraFields: [
                { name: 'Attendance Method', value: scanMethod, inline: true },
            ],
            spreadsheetId: sheetEntry.spreadsheetId, orgName: orgCtx.orgName,
            orgId: orgCtx.orgId, environment: orgCtx.environment,
        }).catch(() => {
            // Fire-and-forget; errors already logged.
        });
        queueDailyAttendanceSummary({
            spreadsheetId: sheetEntry.spreadsheetId,
            orgName: orgCtx.orgName,
            orgId: orgCtx.orgId,
            environment: orgCtx.environment,
        });

        return res.json({
            status: 'success',
            name: studentName,
            time: displayTime,
            sheet: sheetEntry.sheetName,
            mark: computedMark,
            attendanceStatus,
            method: scanMethod,
            fuzzyMatched: !!sheetEntry.fuzzyMatched,
            confidence: recognitionConfidence,
            studentId: sheetEntry.studentId,
            sheetSyncStatus,
        });
    } catch (err) {
        console.error('Scan processing error:', err);
        return res.status(500).json({ status: 'error', message: 'Failed to process scan' });
    }
});


// ─── ATTENDANCE MANAGEMENT ENDPOINTS ────────────────────────────────────────

// In-memory (multer) upload for excused-absence supporting documents. Files
// are relayed straight to Discord as an attachment and never persisted to disk.
const excuseUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

app.get('/api/attendance/students', requireAuth, requirePermission('view_attendance'), async (req, res) => {
    if (!DB_ENABLED || !dbReady) {
        return res.status(503).json({
            status: 'error',
            message: 'Attendance database is temporarily unavailable. Please try again shortly.',
        });
    }
    try {
        const orgCtx = getActiveOrgContext(req);
        const today = getTodayDateString();
        const reconciled = await reconcileAttendanceForOrg(orgCtx.spreadsheetId, orgCtx.orgId, orgCtx.environment);
        const students = reconciled.students.map((s) => ({
            name: s.studentName,
            sheet: s.sheetName,
            todayMark: reconciled.marks.get(s.studentName.toLowerCase())?.mark || null,
            sheetSyncStatus: reconciled.marks.get(s.studentName.toLowerCase())?.sheetSyncStatus || 'unavailable',
        }));
        const orgId = orgCtx.orgId || orgCtx.spreadsheetId || 'legacy';
        const profiles = StudentProfileModel
            ? await StudentProfileModel.find({ orgId }).select('studentId gender').lean()
            : [];
        const genderByStudentId = new Map(profiles.map((profile) => [String(profile.studentId).toLowerCase(), profile.gender]));
        for (const student of students) {
            student.gender = genderByStudentId.get(student.name.toLowerCase()) || null;
        }
        const classDelivery = await classDeliveryCollection.findOne({
            spreadsheetId: attendanceScope(orgCtx.spreadsheetId),
            environment: orgCtx.environment,
            date: today,
        });
        
        // Calculate statistics: Present includes Late records; Late/Excused/Absent are
        // still reported on their own so individual records keep their original status.
        const stats = {
            presentCount: 0,
            malePresentCount: 0,
            femalePresentCount: 0,
            lateCount: 0,
            excusedCount: 0,
            absentCount: 0,
            unmarkedCount: 0,
            totalCount: students.length,
        };
        for (const student of students) {
            const mark = student.todayMark;
            if (mark === '/') {
                stats.presentCount++;
                const gender = String(student.gender || '').trim().toLowerCase();
                if (gender === 'male' || gender === 'm') stats.malePresentCount++;
                if (gender === 'female' || gender === 'f') stats.femalePresentCount++;
            }
            if (mark === 'L') stats.lateCount++;
            else if (mark === 'E') stats.excusedCount++;
            else if (mark === 'X' && classDelivery?.status === 'Class Delivered') stats.absentCount++;
            else if (!mark) stats.unmarkedCount++;
        }
        
        return res.json({
            status: 'success',
            students,
            today,
            stats,
            classDeliveryStatus: classDelivery?.status || 'Pending',
        });
    } catch (err) {
        console.error('attendance/students error:', err);
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.get('/api/class-delivery', requireAuth, requirePermission('view_attendance'), async (req, res) => {
    if (!DB_ENABLED || !dbReady) {
        return res.status(503).json({ status: 'error', message: 'Attendance database is temporarily unavailable.' });
    }
    const orgCtx = getActiveOrgContext(req);
    const date = String(req.query.date || getTodayDateString());
    if (!isValidISODate(date)) {
        return res.status(400).json({ status: 'error', message: 'date must use YYYY-MM-DD format.' });
    }
    try {
        const month = date.slice(0, 7);
        const [year, monthNumber] = month.split('-').map(Number);
        const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
        const nextMonth = monthNumber === 12
            ? `${year + 1}-01-01`
            : `${year}-${String(monthNumber + 1).padStart(2, '0')}-01`;
        const records = await classDeliveryCollection.find({
            spreadsheetId: attendanceScope(orgCtx.spreadsheetId),
            environment: orgCtx.environment,
            date: { $gte: `${month}-01`, $lt: nextMonth },
        }).toArray();
        const current = records.find((record) => record.date === date);
        const deliveredCount = records.filter((record) => record.status === 'Class Delivered').length;
        const noClassCount = records.filter((record) => record.status === 'No Class').length;
        return res.json({
            status: 'success',
            date,
            deliveryStatus: current?.status || 'Pending',
            deliveredCount,
            noClassCount,
            pendingCount: Math.max(0, daysInMonth - deliveredCount - noClassCount),
        });
    } catch (err) {
        console.error('class-delivery read error:', err);
        return res.status(500).json({ status: 'error', message: 'Could not load class delivery status.' });
    }
});

app.put('/api/class-delivery', requireAuth, requirePermission('modify_attendance'), async (req, res) => {
    if (!DB_ENABLED || !dbReady) {
        return res.status(503).json({ status: 'error', message: 'Attendance database is temporarily unavailable.' });
    }
    const orgCtx = getActiveOrgContext(req);
    const date = String(req.body?.date || '');
    const deliveryStatus = String(req.body?.status || '');
    if (!isValidISODate(date)) {
        return res.status(400).json({ status: 'error', message: 'date must use YYYY-MM-DD format.' });
    }
    if (!CLASS_DELIVERY_STATUSES.has(deliveryStatus)) {
        return res.status(400).json({ status: 'error', message: 'status must be Class Delivered, No Class, or Pending.' });
    }
    const now = new Date();
    const filter = {
        spreadsheetId: attendanceScope(orgCtx.spreadsheetId),
        environment: orgCtx.environment,
        date,
    };
    try {
        await classDeliveryCollection.updateOne(filter, {
            $set: {
                ...filter,
                status: deliveryStatus,
                orgId: orgCtx.orgId || null,
                updatedBy: req.admin.username,
                updatedAt: now,
            },
            $setOnInsert: { createdAt: now },
        }, { upsert: true });

        let sheetSyncStatus = 'pending';
        try {
            await syncClassDeliveryMonthToSheets(filter.spreadsheetId, orgCtx.environment, date.slice(0, 7));
            sheetSyncStatus = 'verified';
        } catch (err) {
            sheetSyncStatus = 'failed';
            console.error(`Class delivery Sheets sync failed for ${date}:`, err.message);
        }
        await classDeliveryCollection.updateOne(filter, { $set: { sheetSyncStatus } });
        if (ActivityLogModel) {
            await ActivityLogModel.create({
                orgId: orgCtx.orgId || null,
                environment: orgCtx.environment,
                administrator: req.admin.username,
                category: 'Class Delivery',
                action: 'update',
                target: date,
                newValue: deliveryStatus,
                result: 'SUCCESS',
            });
        }
        return res.json({ status: 'success', date, deliveryStatus, sheetSyncStatus });
    } catch (err) {
        console.error('class-delivery update error:', err);
        return res.status(500).json({ status: 'error', message: 'Could not save class delivery status.' });
    }
});

app.post('/api/attendance/override', requireAuth, requirePermission('modify_attendance'), excuseUpload.single('attachment'), async (req, res) => {
    const { studentName, reason, timeIn, method, timeOut } = req.body;
    const normalizedMark = typeof req.body.mark === 'string' ? req.body.mark.trim().toUpperCase() : '';
    const mark = normalizedMark;
    const orgCtx = getActiveOrgContext(req);
    const section36 = await getSection36Settings(orgCtx.orgId, orgCtx.environment);
    const sourceLabel = String(method || req.body.source || 'web').trim().toLowerCase();
    if (sourceLabel === 'telegram' && !getSection36FeatureStatus(section36, 'telegramOverrideRequests', true)) {
        return res.status(403).json({ status: 'error', message: 'Telegram override requests are disabled for this organisation/environment.' });
    }
    if (sourceLabel === 'discord' && !getSection36FeatureStatus(section36, 'discordOverrideIntegration', true)) {
        return res.status(403).json({ status: 'error', message: 'Discord override integration is disabled for this organisation/environment.' });
    }
    if (!studentName || !mark) return res.status(400).json({ status: 'error', message: 'studentName and mark are required' });
    if (!String(reason || '').trim()) return res.status(400).json({ status: 'error', message: 'An override reason is required.' });
    if (['CHECK', 'CHECKOUT', 'OUT', 'C'].includes(normalizedMark)) {
        if (!isCheckoutEnabledForOrg(orgCtx)) {
            return res.status(403).json({ status: 'error', message: 'Time Out is only available for The eagles eye.' });
        }
        let approvalRequestId = null;
        let approvalDecisionBy = null;
        try {
            const payload = {
                studentName: String(studentName).trim(),
                timeOut: String(timeOut || timeIn || '').trim(),
                reason: String(reason || '').trim(),
            };
            const authorization = await beginOrResumeTelegramOverride(
                req,
                orgCtx,
                'check-out',
                createOverridePayloadHash('check-out', payload, req.file),
                `Check out ${payload.studentName}${payload.timeOut ? ` at ${payload.timeOut}` : ' at the current time'}`,
                payload.reason,
            );
            const earlyResponse = respondWithTelegramAuthorization(res, authorization);
            if (earlyResponse) return earlyResponse;
            approvalRequestId = authorization.requestId;
            approvalDecisionBy = authorization.decisionBy;

            const result = await applyCheckOutOnly({
                studentName,
                spreadsheetId: orgCtx.spreadsheetId,
                timeOut: timeOut || timeIn,
                reason,
                source: 'Manual Override',
                telegramApprovalRequestId: approvalRequestId,
                approvedBy: approvalDecisionBy,
            });
            if (result.status === 'success') {
                await completeTelegramOverrideRequest(approvalRequestId, 'completed', result);
                return res.json(result);
            }
            const responseBody = { status: result.status === 'ambiguous' ? 'ambiguous' : 'error', message: result.message, candidates: result.candidates };
            await completeTelegramOverrideRequest(approvalRequestId, 'failed', responseBody, result.message);
            if (result.status === 'not_found') return res.status(404).json(responseBody);
            if (result.status === 'ambiguous') return res.status(409).json({ ...responseBody, input: studentName });
            if (result.status === 'not_checked_in') return res.status(409).json(responseBody);
            return res.status(500).json(responseBody);
        } catch (err) {
            if (approvalRequestId) await completeTelegramOverrideRequest(approvalRequestId, 'failed', null, err);
            return res.status(err.statusCode || 500).json({ status: 'error', message: err.message });
        }
    }
    if (!ALLOWED_MARKS.includes(mark) && mark !== REMOVE_STATUS_MARK) return res.status(400).json({ status: 'error', message: 'Invalid mark' });
    const today = getTodayDateString();
    const todaySheet = getTodaySheetLabel();
    const moderator = req.admin.username;
    let approvalRequestId = null;
    let approvalDecisionBy = null;
    try {
        const sheetEntry = await findStudentInSheets(studentName, orgCtx.spreadsheetId);
        if (!sheetEntry) return res.status(404).json({ status: 'error', message: 'Student not found' });
        if (sheetEntry.ambiguous) return res.status(409).json({ status: 'ambiguous', input: studentName, candidates: sheetEntry.candidates });

        const existingDoc = await findAttendanceRecord(sheetEntry.studentId, sheetEntry.spreadsheetId, orgCtx.environment);
        const oldEntry = existingDoc && existingDoc.attendanceHistory
            ? existingDoc.attendanceHistory.find((e) => e.date === today) : null;
        const oldMark = oldEntry ? oldEntry.mark : null;
        const overrideMethod = method || 'Manual Override';
        const approvalPayload = {
            studentName: String(studentName).trim(),
            mark,
            oldMark: oldMark || null,
            reason: String(reason || '').trim(),
            timeIn: String(timeIn || '').trim(),
            method: String(overrideMethod || '').trim(),
            timeOut: String(timeOut || '').trim(),
        };
        const newStatusLabel = mark === REMOVE_STATUS_MARK ? 'Unmarked' : (MARK_LABELS[mark] || mark);
        const approvalSummary = `${sheetEntry.studentName}: ${oldMark ? (MARK_LABELS[oldMark] || oldMark) : 'Unmarked'} → ${newStatusLabel}${req.file ? ' (supporting document attached)' : ''}`;
        const authorization = await beginOrResumeTelegramOverride(
            req,
            orgCtx,
            'single',
            createOverridePayloadHash('single', approvalPayload, req.file),
            approvalSummary,
            approvalPayload.reason,
        );
        const earlyResponse = respondWithTelegramAuthorization(res, authorization);
        if (earlyResponse) return earlyResponse;
        approvalRequestId = authorization.requestId;
        approvalDecisionBy = authorization.decisionBy;

        let sheetSyncStatus = 'pending';
        if (mark === REMOVE_STATUS_MARK) {
            await removeAttendanceFromSystem(sheetEntry.studentId, sheetEntry.spreadsheetId, today, orgCtx.environment);
            try {
                await clearAttendanceCell(sheetEntry.sheetName, sheetEntry.rowNumber, todaySheet, sheetEntry.spreadsheetId);
                const verifiedEmpty = await getAttendanceCell(sheetEntry.sheetName, sheetEntry.rowNumber, todaySheet, sheetEntry.spreadsheetId);
                sheetSyncStatus = verifiedEmpty ? 'failed' : 'verified';
            } catch (err) {
                sheetSyncStatus = 'failed';
                console.error(`Attendance Sheets removal sync failed for ${sheetEntry.studentName}:`, err.message);
            }
        } else {
            await recordAttendanceInSystem({
                studentId: sheetEntry.studentId,
                studentName: sheetEntry.studentName,
                spreadsheetId: sheetEntry.spreadsheetId,
                orgId: orgCtx.orgId,
                environment: orgCtx.environment,
                date: today,
                mark,
                timeIn: timeIn || null,
                method: overrideMethod,
                source: 'Manual Override',
                sheetSyncStatus: 'pending',
            });
            try {
                await ensureAttendanceSheetMark(sheetEntry, todaySheet, mark);
                sheetSyncStatus = 'verified';
            } catch (err) {
                sheetSyncStatus = 'failed';
                console.error(`Attendance Sheets override sync failed for ${sheetEntry.studentName}:`, err.message);
            }
        }
        await updateAttendanceSheetSync(sheetEntry.studentId, sheetEntry.spreadsheetId, sheetSyncStatus, new Date(), orgCtx.environment);

        const studentProfile = StudentProfileModel
            ? await StudentProfileModel.findOne({
                orgId: orgCtx.orgId || orgCtx.spreadsheetId || 'legacy',
                studentId: sheetEntry.studentId,
            }).select('section').lean()
            : null;
        const overrideRecord = {
            studentId: sheetEntry.studentId, studentName: sheetEntry.studentName,
            sheet: sheetEntry.sheetName, className: sheetEntry.sheetName, section: studentProfile?.section || null, moderator,
            oldMark: oldMark || null, newMark: mark === REMOVE_STATUS_MARK ? null : mark,
            oldStatus: oldMark ? (MARK_LABELS[oldMark] || oldMark) : 'Unmarked',
            newStatus: mark === REMOVE_STATUS_MARK ? 'Unmarked' : (MARK_LABELS[mark] || mark),
            reason: reason || null, timeIn: timeIn || null,
            date: today, timestamp: new Date(),
            hasAttachment: !!req.file,
            method: overrideMethod,
            orgId: orgCtx.orgId || null,
            orgName: orgCtx.orgName || null,
            environment: orgCtx.environment,
            telegramApprovalRequestId: approvalRequestId,
            approvedBy: approvalDecisionBy,
        };
        await overrideLogCollection.insertOne(overrideRecord);
        await scanLogCollection.insertOne({
            studentId: overrideRecord.studentId,
            name: overrideRecord.studentName,
            sheet: overrideRecord.sheet,
            rowNumber: sheetEntry.rowNumber,
            mark: overrideRecord.newMark,
            statusText: overrideRecord.newStatus,
            date: today,
            timestamp: overrideRecord.timestamp,
            formattedTimestamp: getTimestamp(),
            method: 'Attendance Override',
            actionType: 'Attendance Override',
            previousMark: overrideRecord.oldMark,
            previousStatus: overrideRecord.oldStatus,
            newStatus: overrideRecord.newStatus,
            administrator: moderator,
            moderator,
            reason: overrideRecord.reason,
            spreadsheetId: sheetEntry.spreadsheetId,
            orgId: orgCtx.orgId || null,
            environment: orgCtx.environment,
        });
        // Append override details to the appropriate spreadsheet
        await appendOverrideLogSheet({
            spreadsheetId: sheetEntry.spreadsheetId,
            studentName: sheetEntry.studentName,
            studentId: sheetEntry.studentId,
            previousStatus: overrideRecord.oldStatus,
            newStatus: overrideRecord.newStatus,
            originalTimestamp: oldEntry && oldEntry.timeIn ? oldEntry.timeIn : null,
            overrideTimestamp: overrideRecord.timestamp,
            administrator: moderator,
            reason: reason || null,
            method: overrideMethod,
            orgName: orgCtx.orgName,
        });

        const manilaDate = getManilaDate();
        const fullTs = manilaDate.toLocaleString('en-US', { month:'long', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit', hour12:true });
        sendDiscordNotification({
            title: 'Manual Attendance Override',
            mark: mark === REMOVE_STATUS_MARK ? undefined : mark,
            studentName: sheetEntry.studentName, studentId: sheetEntry.studentId,
            scanTime: fullTs,
            attendanceStatus: `${overrideRecord.oldStatus} → ${overrideRecord.newStatus}`,
            extraFields: [
                { name: 'Administrator', value: moderator, inline: true },
                { name: 'Reason', value: reason || '—', inline: true },
                { name: 'Attendance Method', value: overrideMethod, inline: true },
            ],
            spreadsheetId: sheetEntry.spreadsheetId, orgName: orgCtx.orgName,
            orgId: orgCtx.orgId, environment: orgCtx.environment,
            fileBuffer: req.file ? req.file.buffer : null,
            fileName: req.file ? req.file.originalname : null,
            fileNote: req.file ? `📎 ${req.file.originalname}` : null,
        }).catch(() => {});
        queueDailyAttendanceSummary({
            spreadsheetId: sheetEntry.spreadsheetId,
            orgName: orgCtx.orgName,
            orgId: orgCtx.orgId,
            environment: orgCtx.environment,
        });

        const responseBody = { status: 'success', name: sheetEntry.studentName, mark: mark === REMOVE_STATUS_MARK ? null : mark, oldMark, sheetSyncStatus };
        await completeTelegramOverrideRequest(approvalRequestId, 'completed', responseBody);
        return res.json(responseBody);
    } catch (err) {
        if (approvalRequestId) await completeTelegramOverrideRequest(approvalRequestId, 'failed', null, err);
        console.error('attendance/override error:', err);
        return res.status(err.statusCode || 500).json({ status: 'error', message: err.message });
    }
});

app.post('/api/attendance/check-out', requireAuth, requirePermission('modify_attendance'), async (req, res) => {
    const { studentName, timeOut, reason } = req.body;
    if (!studentName) {
        return res.status(400).json({ status: 'error', message: 'studentName is required' });
    }
    if (!String(reason || '').trim()) {
        return res.status(400).json({ status: 'error', message: 'An override reason is required.' });
    }

    const orgCtx = getActiveOrgContext(req);
    const section36 = await getSection36Settings(orgCtx.orgId, orgCtx.environment);
    if (!getSection36FeatureStatus(section36, 'qrCheckInOut', true)) {
        return res.status(403).json({ status: 'error', message: 'QR check-in/check-out is disabled for this organisation/environment.' });
    }
    if (!isCheckoutEnabledForOrg(orgCtx)) {
        return res.status(403).json({ status: 'error', message: 'Time Out is only available for The eagles eye.' });
    }
    let approvalRequestId = null;
    let approvalDecisionBy = null;
    try {
        const payload = {
            studentName: String(studentName).trim(),
            timeOut: String(timeOut || '').trim(),
            reason: String(reason || '').trim(),
        };
        const authorization = await beginOrResumeTelegramOverride(
            req,
            orgCtx,
            'check-out',
            createOverridePayloadHash('check-out', payload),
            `Check out ${payload.studentName}${payload.timeOut ? ` at ${payload.timeOut}` : ' at the current time'}`,
            payload.reason,
        );
        const earlyResponse = respondWithTelegramAuthorization(res, authorization);
        if (earlyResponse) return earlyResponse;
        approvalRequestId = authorization.requestId;
        approvalDecisionBy = authorization.decisionBy;

        const result = await applyCheckOutOnly({
            studentName,
            spreadsheetId: orgCtx.spreadsheetId,
            timeOut,
            reason,
            source: 'Manual Check Out',
            telegramApprovalRequestId: approvalRequestId,
            approvedBy: approvalDecisionBy,
        });
        if (result.status === 'success') {
            await completeTelegramOverrideRequest(approvalRequestId, 'completed', result);
            return res.json(result);
        }
        const responseBody = { status: result.status === 'ambiguous' ? 'ambiguous' : 'error', message: result.message, candidates: result.candidates };
        await completeTelegramOverrideRequest(approvalRequestId, 'failed', responseBody, result.message);
        if (result.status === 'not_found') return res.status(404).json(responseBody);
        if (result.status === 'ambiguous') return res.status(409).json({ ...responseBody, input: studentName });
        if (result.status === 'not_checked_in') return res.status(409).json(responseBody);
        return res.status(500).json(responseBody);
    } catch (err) {
        if (approvalRequestId) await completeTelegramOverrideRequest(approvalRequestId, 'failed', null, err);
        console.error('attendance/check-out error:', err);
        return res.status(err.statusCode || 500).json({ status: 'error', message: err.message });
    }
});

app.post('/api/attendance/bulk-override', requireAuth, requirePermission('modify_attendance'), excuseUpload.single('attachment'), async (req, res) => {
    const { reason, method } = req.body;
    const mark = String(req.body.mark || '').trim().toUpperCase();
    const bulkMethod = method || 'Manual Override';
    let studentList = Array.isArray(req.body.students) ? req.body.students : null;
    if (typeof req.body.students === 'string') {
        try {
            studentList = JSON.parse(req.body.students);
        } catch {
            return res.status(400).json({ status: 'error', message: 'students must be a valid JSON array' });
        }
    }
    if (Array.isArray(studentList)) studentList = studentList.map((name) => String(name || '').trim()).filter(Boolean);
    if (!studentList || !Array.isArray(studentList) || studentList.length === 0 || !mark)
        return res.status(400).json({ status: 'error', message: 'students[] and mark are required' });
    if (!String(reason || '').trim()) return res.status(400).json({ status: 'error', message: 'An override reason is required.' });
    if (!ALLOWED_MARKS.includes(mark) && mark !== REMOVE_STATUS_MARK) return res.status(400).json({ status: 'error', message: 'Invalid mark' });
    const today = getTodayDateString();
    const todaySheet = getTodaySheetLabel();
    const moderator = req.admin.username;
    const orgCtx = getActiveOrgContext(req);
    const normalizedReason = String(reason || '').trim();
    let approvalDecisionBy = null;
    const approvalPayload = {
        students: studentList,
        mark,
        reason: normalizedReason,
        method: String(bulkMethod || '').trim(),
    };
    const previewNames = studentList.slice(0, 12).join(', ');
    const moreNames = studentList.length > 12 ? `, and ${studentList.length - 12} more` : '';
    const approvalSummary = `Bulk ${mark === REMOVE_STATUS_MARK ? 'status removal' : (MARK_LABELS[mark] || mark)} for ${studentList.length} student(s): ${previewNames}${moreNames}${req.file ? ' (supporting document attached)' : ''}`;
    let approvalRequestId = null;
    try {
        const authorization = await beginOrResumeTelegramOverride(
            req,
            orgCtx,
            'bulk',
            createOverridePayloadHash('bulk', approvalPayload, req.file),
            approvalSummary,
            normalizedReason,
        );
        const earlyResponse = respondWithTelegramAuthorization(res, authorization);
        if (earlyResponse) return earlyResponse;
        approvalRequestId = authorization.requestId;
        approvalDecisionBy = authorization.decisionBy;
    } catch (err) {
        return res.status(err.statusCode || 500).json({ status: 'error', message: err.message });
    }
    const results = [];
    for (const studentName of studentList) {
        try {
            const sheetEntry = await findStudentInSheets(studentName, orgCtx.spreadsheetId);
            if (!sheetEntry) { results.push({ name: studentName, status: 'not_found' }); continue; }
            if (sheetEntry.ambiguous) { results.push({ name: studentName, status: 'ambiguous', candidates: sheetEntry.candidates }); continue; }
            const existingDoc = await findAttendanceRecord(sheetEntry.studentId, sheetEntry.spreadsheetId, orgCtx.environment);
            const oldEntry = existingDoc && existingDoc.attendanceHistory
                ? existingDoc.attendanceHistory.find((e) => e.date === today) : null;
            const oldMark = oldEntry ? oldEntry.mark : null;
            let sheetSyncStatus = 'pending';
            if (mark === REMOVE_STATUS_MARK) {
                await removeAttendanceFromSystem(sheetEntry.studentId, sheetEntry.spreadsheetId, today, orgCtx.environment);
                try {
                    await clearAttendanceCell(sheetEntry.sheetName, sheetEntry.rowNumber, todaySheet, sheetEntry.spreadsheetId);
                    const verifiedEmpty = await getAttendanceCell(sheetEntry.sheetName, sheetEntry.rowNumber, todaySheet, sheetEntry.spreadsheetId);
                    sheetSyncStatus = verifiedEmpty ? 'failed' : 'verified';
                } catch (err) {
                    sheetSyncStatus = 'failed';
                    console.error(`Attendance Sheets bulk removal sync failed for ${sheetEntry.studentName}:`, err.message);
                }
            } else {
                await recordAttendanceInSystem({
                    studentId: sheetEntry.studentId,
                    studentName: sheetEntry.studentName,
                    spreadsheetId: sheetEntry.spreadsheetId,
                    orgId: orgCtx.orgId,
                    environment: orgCtx.environment,
                    date: today,
                    mark,
                    method: bulkMethod,
                    source: 'Bulk Manual Override',
                    sheetSyncStatus: 'pending',
                });
                try {
                    await ensureAttendanceSheetMark(sheetEntry, todaySheet, mark);
                    sheetSyncStatus = 'verified';
                } catch (err) {
                    sheetSyncStatus = 'failed';
                    console.error(`Attendance Sheets bulk override sync failed for ${sheetEntry.studentName}:`, err.message);
                }
            }
            await updateAttendanceSheetSync(sheetEntry.studentId, sheetEntry.spreadsheetId, sheetSyncStatus, new Date(), orgCtx.environment);
            const studentProfile = StudentProfileModel
                ? await StudentProfileModel.findOne({
                    orgId: orgCtx.orgId || orgCtx.spreadsheetId || 'legacy',
                    studentId: sheetEntry.studentId,
                }).select('section').lean()
                : null;
            const overrideRecord = {
                studentId: sheetEntry.studentId, studentName: sheetEntry.studentName,
                sheet: sheetEntry.sheetName, className: sheetEntry.sheetName, section: studentProfile?.section || null, moderator, oldMark: oldMark || null, newMark: mark === REMOVE_STATUS_MARK ? null : mark,
                oldStatus: oldMark ? (MARK_LABELS[oldMark] || oldMark) : 'Unmarked',
                newStatus: mark === REMOVE_STATUS_MARK ? 'Unmarked' : (MARK_LABELS[mark] || mark),
                reason: reason || 'Bulk action', timeIn: null, date: today, timestamp: new Date(),
                hasAttachment: !!req.file,
                method: bulkMethod,
                orgId: orgCtx.orgId || null,
                environment: orgCtx.environment,
                orgName: orgCtx.orgName || null,
                telegramApprovalRequestId: approvalRequestId,
                approvedBy: approvalDecisionBy,
            };
            await overrideLogCollection.insertOne(overrideRecord);
            await scanLogCollection.insertOne({
                studentId: overrideRecord.studentId,
                name: overrideRecord.studentName,
                sheet: overrideRecord.sheet,
                rowNumber: sheetEntry.rowNumber,
                mark: overrideRecord.newMark,
                statusText: overrideRecord.newStatus,
                date: today,
                timestamp: overrideRecord.timestamp,
                formattedTimestamp: getTimestamp(),
                method: 'Attendance Override',
                actionType: 'Attendance Override',
                previousMark: overrideRecord.oldMark,
                previousStatus: overrideRecord.oldStatus,
                newStatus: overrideRecord.newStatus,
                administrator: moderator,
                moderator,
                reason: overrideRecord.reason,
                spreadsheetId: sheetEntry.spreadsheetId,
                orgId: orgCtx.orgId || null,
                environment: orgCtx.environment,
            });
            await appendOverrideLogSheet({
                spreadsheetId: sheetEntry.spreadsheetId,
                studentName: sheetEntry.studentName,
                studentId: sheetEntry.studentId,
                previousStatus: overrideRecord.oldStatus,
                newStatus: overrideRecord.newStatus,
                originalTimestamp: null,
                overrideTimestamp: overrideRecord.timestamp,
                administrator: moderator,
                reason: overrideRecord.reason,
                method: bulkMethod,
                orgName: orgCtx.orgName,
            });
            sendDiscordNotification({
                title: 'Bulk Attendance Override',
                mark: mark === REMOVE_STATUS_MARK ? undefined : mark,
                studentName: sheetEntry.studentName, studentId: sheetEntry.studentId,
                scanTime: overrideRecord.timestamp.toLocaleString('en-US', { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }),
                attendanceStatus: `${overrideRecord.oldStatus} → ${overrideRecord.newStatus}`,
                extraFields: [
                    { name: 'Administrator', value: moderator, inline: true },
                    { name: 'Reason', value: overrideRecord.reason, inline: true },
                    { name: 'Attendance Method', value: bulkMethod, inline: true },
                ],
                spreadsheetId: sheetEntry.spreadsheetId, orgName: orgCtx.orgName,
                orgId: orgCtx.orgId, environment: orgCtx.environment,
                fileBuffer: req.file ? req.file.buffer : null,
                fileName: req.file ? req.file.originalname : null,
                fileNote: req.file ? `📎 ${req.file.originalname}` : null,
            }).catch(() => {});
            results.push({ name: studentName, status: 'success', sheetSyncStatus });
        } catch (err) { results.push({ name: studentName, status: 'error', message: err.message }); }
    }
    queueDailyAttendanceSummary({
        spreadsheetId: orgCtx.spreadsheetId,
        orgName: orgCtx.orgName,
        orgId: orgCtx.orgId,
        environment: orgCtx.environment,
    });
    const responseBody = { status: 'success', results };
    await completeTelegramOverrideRequest(approvalRequestId, 'completed', responseBody);
    return res.json(responseBody);
});

app.get('/api/attendance/override-requests/:requestId', requireAuth, requirePermission('modify_attendance'), async (req, res) => {
    const requestId = String(req.params.requestId || '');
    if (!/^[a-f0-9]{32}$/i.test(requestId)) {
        return res.status(400).json({ status: 'error', message: 'Invalid authorization request ID.' });
    }
    try {
        const orgCtx = getActiveOrgContext(req);
        const organizationFilter = orgCtx.orgId
            ? { orgId: orgCtx.orgId }
            : { spreadsheetId: orgCtx.spreadsheetId };
        const request = await overrideApprovalCollection.findOne({
            _id: requestId,
            requesterUsername: req.admin.username,
            environment: orgCtx.environment,
            ...organizationFilter,
        });
        if (!request) return res.status(404).json({ status: 'error', message: 'Authorization request not found.' });

        if (['pending', 'approved'].includes(request.status) && request.expiresAt <= new Date()) {
            await overrideApprovalCollection.updateOne(
                { _id: requestId, status: request.status },
                { $set: { status: 'expired', completedAt: new Date() } },
            );
            request.status = 'expired';
        }
        return res.json({
            status: 'success',
            request: {
                status: request.status,
                expiresAt: request.expiresAt,
                decisionBy: request.decisionBy || null,
                result: request.result || null,
                message: request.applicationError || null,
            },
        });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.get('/api/attendance/history', requireAuth, requirePermission('view_attendance'), async (req, res) => {
    const { student } = req.query;
    if (!student) return res.status(400).json({ status: 'error', message: 'student param required' });
    try {
        const orgCtx = getActiveOrgContext(req);
        const sheetEntry = await findStudentInSheets(student, orgCtx.spreadsheetId);
        const studentId = sheetEntry && !sheetEntry.ambiguous ? sheetEntry.studentId : student;
        const doc = await findAttendanceRecord(studentId, orgCtx.spreadsheetId, orgCtx.environment);
        const history = doc ? (doc.attendanceHistory || []).sort((a, b) => b.date.localeCompare(a.date)) : [];
        return res.json({ status: 'success', history });
    } catch (err) { return res.status(500).json({ status: 'error', message: err.message }); }
});

app.get('/api/attendance/overrides', requireAuth, requirePermission('view_logs'), async (req, res) => {
    const { range, moderator, student, date, status } = req.query;
    const orgCtx = getActiveOrgContext(req);
    const filter = { orgId: orgCtx.orgId || orgCtx.spreadsheetId || null, environment: orgCtx.environment };
    const now = getManilaDate();
    if (range === 'today') { filter.date = getTodayDateString(); }
    else if (range === 'week') { const s = new Date(now); s.setDate(now.getDate() - 7); filter.timestamp = { $gte: s }; }
    else if (range === 'month') { const s = new Date(now); s.setDate(now.getDate() - 30); filter.timestamp = { $gte: s }; }
    if (moderator) filter.moderator = moderator.toLowerCase();
    if (student) filter.studentName = { $regex: escapeRegExp(student), $options: 'i' };
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(String(date))) filter.date = date;
    if (status) filter.newStatus = status;
    try {
        const logs = await overrideLogCollection.find(filter).sort({ timestamp: -1 }).limit(200).toArray();
        return res.json({ status: 'success', logs });
    } catch (err) { return res.status(500).json({ status: 'error', message: err.message }); }
});

app.get('/api/scan-logs', requireAuth, requirePermission('view_logs'), async (req, res) => {
    const { student, date, administrator, actionType, status } = req.query;
    const orgCtx = getActiveOrgContext(req);
    const filter = {
        spreadsheetId: attendanceScope(orgCtx.spreadsheetId),
        environment: orgCtx.environment,
        ...(orgCtx.orgId ? { orgId: orgCtx.orgId } : {}),
    };
    if (student) filter.name = { $regex: escapeRegExp(student), $options: 'i' };
    if (administrator) filter.administrator = String(administrator).trim().toLowerCase();
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(String(date))) filter.date = date;
    if (actionType) {
        filter.$or = [
            { actionType: String(actionType) },
            { method: String(actionType) },
        ];
    }
    if (status) {
        filter.$and = [
            ...(filter.$or ? [{ $or: filter.$or }] : []),
            { $or: [{ statusText: String(status) }, { newStatus: String(status) }] },
        ];
        delete filter.$or;
    }
    try {
        const logs = await scanLogCollection.find(filter).sort({ timestamp: -1 }).limit(300).toArray();
        return res.json({ status: 'success', logs });
    } catch (err) {
        console.error('scan logs read error:', err);
        return res.status(500).json({ status: 'error', message: 'Could not load scan logs.' });
    }
});


// ─── REPAIR ENDPOINTS ───────────────────────────────────────────────────────

// Normalize a date string for fuzzy matching (handles "Jun 1", "Jun 01", "June 1", etc.)
function normalizeDateLabel(str) {
    if (!str) return '';
    const s = str.toString().trim();
    // Try parsing as a real date, then reformat to our canonical format
    const parsed = new Date(s + ' 2026');
    if (!isNaN(parsed.getTime())) {
        return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }
    return s.replace(/\s+/g, ' ').trim();
}

// Read the full header row for a sheet, return [{rawLabel, normalizedLabel, colIndex}]
async function getSheetDateHeaders(sheetName, spreadsheetId = null) {
    const target = spreadsheetId ? getTargetForSpreadsheet(spreadsheetId) : getTargetForSheet(sheetName);
    const startLetter = columnNumberToLetter(ATTENDANCE_START_COLUMN);
    const endLetter = columnNumberToLetter(ATTENDANCE_END_COLUMN);
    const range = `${sheetName}!${startLetter}${DATE_HEADER_ROW}:${endLetter}${DATE_HEADER_ROW}`;
    const response = await sheetsService.spreadsheets.values.get({ spreadsheetId: target.spreadsheetId, range });
    const header = response.data.values?.[0] || [];
    return header.map((cell, i) => ({
        rawLabel: (cell || '').toString().trim(),
        normalizedLabel: normalizeDateLabel((cell || '').toString().trim()),
        colIndex: ATTENDANCE_START_COLUMN + i,
    })).filter(h => h.rawLabel !== '');
}

// Preview: find all scan log entries where stored date != Manila date of timestamp
app.get('/api/repair/preview', requireAuth, requirePermission('modify_attendance'), async (req, res) => {
    try {
        const orgCtx = getActiveOrgContext(req);
        const logs = await scanLogCollection.find({
            ...(orgCtx.spreadsheetId ? { spreadsheetId: orgCtx.spreadsheetId } : {}),
            ...(orgCtx.orgId ? { $or: [{ orgId: orgCtx.orgId }, { orgId: { $exists: false } }] } : {}),
        }).sort({ timestamp: 1 }).toArray();
        const mismatches = [];
        for (const log of logs) {
            if (!log.timestamp || !log.date || !log.name) continue;
            const correctDate = new Date(log.timestamp).toLocaleDateString('en-US', {
                timeZone: 'Asia/Manila', month: 'short', day: 'numeric',
            });
            const stored = normalizeDateLabel(log.date);
            const correct = normalizeDateLabel(correctDate);
            if (stored !== correct) {
                mismatches.push({
                    _id: log._id,
                    studentName: log.name,
                    storedDate: log.date,
                    correctDate,
                    mark: log.mark || '/',
                    sheet: log.sheet,
                    timestamp: log.timestamp,
                });
            }
        }
        return res.json({ status: 'success', count: mismatches.length, mismatches });
    } catch (err) {
        console.error('repair/preview error:', err);
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

// Fix: move marks from wrong columns to correct columns based on scan log timestamps
app.post('/api/repair/fix', requireAuth, requirePermission('modify_attendance'), async (req, res) => {
    const results = [];
    try {
        const orgCtx = getActiveOrgContext(req);
        const logs = await scanLogCollection.find({
            name: { $ne: null },
            ...(orgCtx.spreadsheetId ? { spreadsheetId: orgCtx.spreadsheetId } : {}),
            ...(orgCtx.orgId ? { $or: [{ orgId: orgCtx.orgId }, { orgId: { $exists: false } }] } : {}),
        }).sort({ timestamp: 1 }).toArray();
        // Build map: studentId -> { wrongDate, correctDate, mark, sheet, rowNumber }
        // Only fix where stored date != correct date
        const fixes = [];
        for (const log of logs) {
            if (!log.timestamp || !log.date || !log.name) continue;
            const correctDate = new Date(log.timestamp).toLocaleDateString('en-US', {
                timeZone: 'Asia/Manila', month: 'short', day: 'numeric',
            });
            if (normalizeDateLabel(log.date) !== normalizeDateLabel(correctDate)) {
                fixes.push({
                    studentName: log.name,
                    wrongDate: log.date,
                    correctDate,
                    mark: log.mark || '/',
                    sheet: log.sheet,
                    spreadsheetId: log.spreadsheetId || orgCtx.spreadsheetId,
                });
            }
        }

        if (fixes.length === 0) return res.json({ status: 'success', message: 'No mismatches found — nothing to fix.', results: [] });

        // Build per-sheet header maps once
        const headerMaps = {};
        for (const target of getSpreadsheetTargets()) {
            for (const sheet of target.sheets) {
                headerMaps[`${target.spreadsheetId}:${sheet.name}`] = await getSheetDateHeaders(sheet.name, target.spreadsheetId);
            }
        }

        for (const fix of fixes) {
            try {
                const sheetEntry = await findStudentInSheets(fix.studentName, fix.spreadsheetId);
                if (!sheetEntry || sheetEntry.ambiguous) { results.push({ name: fix.studentName, status: 'not_found' }); continue; }

                const headers = headerMaps[`${sheetEntry.spreadsheetId || PRIMARY_SPREADSHEET_ID}:${sheetEntry.sheetName}`] || [];

                // Find wrong column (fuzzy match)
                const wrongNorm = normalizeDateLabel(fix.wrongDate);
                const wrongHeader = headers.find(h => h.normalizedLabel === wrongNorm);

                // Find/create correct column
                const correctColIndex = await getOrCreateDateColumn(sheetEntry.sheetName, fix.correctDate, sheetEntry.spreadsheetId || PRIMARY_SPREADSHEET_ID);
                const correctLetter = columnNumberToLetter(correctColIndex);

                // Clear wrong column if found
                if (wrongHeader) {
                    const wrongLetter = columnNumberToLetter(wrongHeader.colIndex);
                    await sheetsService.spreadsheets.values.update({
                        spreadsheetId: sheetEntry.spreadsheetId || PRIMARY_SPREADSHEET_ID,
                        range: `${sheetEntry.sheetName}!${wrongLetter}${sheetEntry.rowNumber}`,
                        valueInputOption: 'USER_ENTERED',
                        resource: { values: [['']] },
                    });
                }

                // Write to correct column
                await sheetsService.spreadsheets.values.update({
                    spreadsheetId: sheetEntry.spreadsheetId || PRIMARY_SPREADSHEET_ID,
                    range: `${sheetEntry.sheetName}!${correctLetter}${sheetEntry.rowNumber}`,
                    valueInputOption: 'USER_ENTERED',
                    resource: { values: [[fix.mark]] },
                });

                // Fix MongoDB attendanceHistory
                await attendanceCollection.updateOne(
                    attendanceFilter(fix.studentName, sheetEntry.spreadsheetId),
                    { $pull: { attendanceHistory: { date: fix.wrongDate } } }
                );
                await attendanceCollection.updateOne(
                    attendanceFilter(fix.studentName, sheetEntry.spreadsheetId),
                    {
                        $set: {
                            name: fix.studentName,
                            spreadsheetId: attendanceScope(sheetEntry.spreadsheetId),
                        },
                        $addToSet: { attendanceHistory: { date: fix.correctDate, mark: fix.mark } },
                    },
                    { upsert: true }
                );

                // Fix scanLog date
                await scanLogCollection.updateMany(
                    { name: fix.studentName, date: fix.wrongDate },
                    { $set: { date: fix.correctDate } }
                );

                results.push({ name: fix.studentName, from: fix.wrongDate, to: fix.correctDate, status: 'fixed' });
            } catch (err) {
                results.push({ name: fix.studentName, status: 'error', message: err.message });
            }
        }

        return res.json({ status: 'success', fixed: results.filter(r => r.status === 'fixed').length, results });
    } catch (err) {
        console.error('repair/fix error:', err);
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

// Automatic absence marking at 7:31 AM — runs once per organization so each
// org's roster, Sheets, and Discord bot notifications stay isolated from the others.
async function markAbsencesAtCutoff(currentTime = null) {
    if (!DB_ENABLED || !dbReady) {
        console.warn('⏸️ Automatic absence marking skipped because MongoDB is not connected.');
        return;
    }
    const today = getTodayDateString();
    const todaySheet = getTodaySheetLabel();
    const timestamp = getTimestamp();

    for (const target of getSpreadsheetTargets()) {
        try {
            const orgMeta = ALL_ORG_META.find((o) => o.spreadsheetId === target.spreadsheetId);
            const orgName = target.orgName || (orgMeta && orgMeta.name) || null;
            const orgId = target.orgId || (orgMeta && orgMeta.orgId) || null;
            if (!orgId) {
                console.warn(`⏭️ Automatic absence marking skipped for ${target.spreadsheetId}: organization is not registered.`);
                continue;
            }

            // Automatic absence is organization-specific and opt-in. Never
            // fall back to a global/default true value for an unknown org.
            const attendanceSettings = (await getOrganizationSettings(orgId, 'production')).attendance || {};
            if (attendanceSettings.automaticAbsent !== true) {
                console.log(`⏭️ Automatic absence marking disabled for ${orgName || target.spreadsheetId}`);
                continue;
            }
            const configuredCutoff = String(attendanceSettings.automaticAbsentTime || '07:31').slice(0, 5);
            if (currentTime && configuredCutoff !== currentTime) continue;

            const classDelivery = await classDeliveryCollection.findOne({
                spreadsheetId: attendanceScope(target.spreadsheetId),
                environment: 'production',
                date: today,
            });
            if (classDelivery?.status !== 'Class Delivered') {
                console.log(`⏭️ Automatic absence marking skipped for ${orgName || target.spreadsheetId}: class is ${classDelivery?.status || 'Pending'}.`);
                continue;
            }

            await loadRosterIntoCache(target.spreadsheetId);
            const cacheKey = target.spreadsheetId || 'ALL';
            const allStudents = [...((rosterCache[cacheKey] && rosterCache[cacheKey].data.values()) || [])];
            if (allStudents.length === 0) continue;

            // MongoDB is authoritative; Sheets are only a legacy import/sync target.
            const reconciled = await reconcileAttendanceForOrg(target.spreadsheetId, orgId, 'production');
            const markedStudents = new Set();
            for (const [studentName, attendance] of reconciled.marks.entries()) {
                if (ALLOWED_MARKS.includes(attendance.mark)) {
                    markedStudents.add(studentName);
                }
            }

            const studentsToMarkAbsent = allStudents.filter((s) => !markedStudents.has(s.studentName.toLowerCase()));

            for (const student of studentsToMarkAbsent) {
                try {
                    const markedAt = new Date();
                    await recordAttendanceInSystem({
                        studentId: student.studentName,
                        studentName: student.studentName,
                        spreadsheetId: target.spreadsheetId,
                        orgId,
                        environment: 'production',
                        date: today,
                        mark: 'X',
                        timeIn: '7:31 AM',
                        method: 'Automatic System Override',
                        source: 'Automatic Absence Scheduler',
                        sheetSyncStatus: 'pending',
                    });
                    let sheetSyncStatus = 'pending';
                    try {
                        await ensureAttendanceSheetMark(student, todaySheet, 'X');
                        sheetSyncStatus = 'verified';
                    } catch (err) {
                        sheetSyncStatus = 'failed';
                        console.error(`Failed to sync absence for ${student.studentName}:`, err.message);
                    }
                    await updateAttendanceSheetSync(student.studentName, target.spreadsheetId, sheetSyncStatus, markedAt);
                    await scanLogCollection.insertOne({
                        studentId: student.studentName,
                        name: student.studentName,
                        sheet: student.sheetName,
                        rowNumber: student.rowNumber,
                        mark: 'X',
                        statusText: 'Absent',
                        date: today,
                        timestamp: new Date(),
                        formattedTimestamp: timestamp,
                        method: 'Automatic System Override',
                        automated: true,
                        spreadsheetId: target.spreadsheetId,
                    });

                    sendDiscordNotification({
                        title: '⏰ Automatic Absence Marking',
                        mark: 'X',
                        studentName: student.studentName,
                        studentId: student.studentName,
                        scanTime: `${today} 7:31 AM (Automated)`,
                        attendanceStatus: 'Absent (Auto-marked due to attendance cutoff)',
                        extraFields: [{ name: 'Administrator', value: 'Automatic System', inline: true }],
                        spreadsheetId: target.spreadsheetId, orgName,
                        orgId, environment: 'production',
                    }).catch(() => {});
                } catch (err) {
                    console.error(`Failed to mark ${student.studentName} as absent:`, err.message);
                }
            }

            console.log(`✅ Automatically marked ${studentsToMarkAbsent.length} students absent at 7:31 AM cutoff for ${orgName || target.spreadsheetId}`);
            sendDailyAttendanceSummary({ spreadsheetId: target.spreadsheetId, orgName, orgId, environment: 'production' })
                .catch((err) => console.error('Daily attendance summary failed:', err.message));
        } catch (err) {
            console.error(`Automatic absence marking failed for ${target.spreadsheetId}:`, err.message);
        }
    }
}

function scheduleAbsenceMarking() {
    console.log('📅 Automatic absence marking scheduler started (checks configured cutoff times in Manila time)');
    setInterval(() => {
        const now = getManilaComponents();
        const pad = (value) => String(value).padStart(2, '0');
        const currentTime = `${pad(now.hour)}:${pad(now.minute)}`;
        const cutoffKey = `${now.year}-${now.month}-${now.day}-${currentTime}`;
        if (lastAbsenceCutoffRun !== cutoffKey) {
            lastAbsenceCutoffRun = cutoffKey;
            markAbsencesAtCutoff(currentTime);
        }
    }, 60000); // Check every minute
}

const PORT = process.env.PORT || 5000;

process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err);
});

process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection:', reason);
});

// Bind the HTTP port before connecting to external services so Render health
// checks can succeed while MongoDB is still connecting.
const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Attendance server running on port ${PORT} (bound to 0.0.0.0)`);
    scheduleAbsenceMarking();
    ensureDiscordBot();

    const mongoStartup = connectDb()
        .then(() => console.log('✅ Startup database initialization complete'))
        .catch((err) => {
            console.error('Unable to connect to MongoDB; HTTP server remains available:', err.message);
        });

    if (TELEGRAM_LOCK_USE_POSTGRES) {
        connectReplitDb()
            .catch((err) => {
                replitDbReady = false;
                console.error('Unable to connect to the legacy Telegram poller lock database; HTTP server remains available:', err.message);
            })
            .finally(() => ensureTelegramBot());
    } else {
        mongoStartup.finally(() => ensureTelegramBot());
    }
});

server.on('error', (err) => {
    console.error('Server listen error:', err);
    if (err.code === 'EACCES') {
        console.error(`Port ${PORT} requires elevated privileges. Try using a higher port like 8080 or run as administrator.`);
    } else if (err.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Use a different PORT environment variable.`);
    }
    process.exit(1);
});

function shutdown(signal) {
    console.log(`${signal} received; shutting down HTTP server.`);
    const forceExitTimer = setTimeout(() => process.exit(1), 10000);
    forceExitTimer.unref();
    const serverClosed = new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections?.();
    });
    Promise.allSettled([
        serverClosed,
        stopTelegramPolling({ pause: false }),
        discordBotClient ? Promise.resolve().then(() => discordBotClient.destroy()) : Promise.resolve(),
        mongoose.connection.readyState !== 0 ? mongoose.disconnect() : Promise.resolve(),
        replitDbPool ? replitDbPool.end() : Promise.resolve(),
    ]).then((results) => {
        clearTimeout(forceExitTimer);
        for (const result of results) {
            if (result.status === 'rejected') {
                console.error('Shutdown cleanup failed:', result.reason?.message || result.reason);
            }
        }
        process.exit(0);
    });
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));