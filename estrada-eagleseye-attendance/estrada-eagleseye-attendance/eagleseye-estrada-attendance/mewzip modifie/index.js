const path = require('node:path');
const { spawn } = require('node:child_process');

const RESTART_EXIT_CODE = 75;
const applicationEntry = path.join(__dirname, 'Estrada-attendance', 'Estrada-attendance', 'index.js');
const applicationDirectory = path.dirname(applicationEntry);

let applicationProcess = null;
let shuttingDown = false;

function startApplication() {
    if (shuttingDown) return;
    console.log('Starting attendance application process.');
    const child = spawn(process.execPath, [applicationEntry], {
        cwd: applicationDirectory,
        env: process.env,
        stdio: 'inherit',
    });
    applicationProcess = child;

    child.once('error', (error) => {
        console.error('Unable to start attendance application:', error);
        if (applicationProcess === child) applicationProcess = null;
        process.exit(1);
    });

    child.once('exit', (code, signal) => {
        if (applicationProcess === child) applicationProcess = null;
        if (shuttingDown) {
            process.exit(0);
            return;
        }
        if (code === RESTART_EXIT_CODE) {
            console.log('Attendance application requested a full restart; starting a fresh process.');
            setTimeout(startApplication, 300);
            return;
        }
        console.error(`Attendance application exited unexpectedly (code=${code}, signal=${signal || 'none'}).`);
        process.exit(code || 1);
    });
}

function stopApplication(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (applicationProcess && applicationProcess.exitCode === null) {
        applicationProcess.kill(signal);
        const forceExit = setTimeout(() => {
            applicationProcess?.kill('SIGKILL');
            process.exit(1);
        }, 10000);
        forceExit.unref();
    } else {
        process.exit(0);
    }
}

process.on('SIGTERM', () => stopApplication('SIGTERM'));
process.on('SIGINT', () => stopApplication('SIGINT'));

startApplication();