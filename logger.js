const fs = require('fs');
const path = require('path');
const winston = require('winston');

const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'proxy.log');
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const LOG_MAX_SIZE = parseInt(process.env.LOG_MAX_SIZE) || 5 * 1024 * 1024; // bytes per file
const LOG_MAX_FILES = parseInt(process.env.LOG_MAX_FILES) || 10;

const { combine, timestamp, json, printf } = winston.format;

const logger = winston.createLogger({
    level: LOG_LEVEL,
    format: timestamp(),
    transports: [
        new winston.transports.Console({
            handleExceptions: true,
            format: printf(({ timestamp, level, message, ...fields }) =>
                `${timestamp} ${level} ${message} ${JSON.stringify(fields)}`),
        }),
    ],
});

// A problem writing logs (full disk, bad permissions) must not take the proxy
// down with it. Without this listener, winston's 'error' event would be thrown.
logger.on('error', (error) => console.error('Logging error:', error));

try {
    // winston stays silent if it can't open the file, so check first
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.closeSync(fs.openSync(LOG_FILE, 'a'));

    // One JSON object per line. proxy.log is always the newest file; older ones
    // are proxy1.log (most recent) and up.
    logger.add(new winston.transports.File({
        filename: LOG_FILE,
        maxsize: LOG_MAX_SIZE,
        maxFiles: LOG_MAX_FILES,
        tailable: true,
        handleExceptions: true,
        format: combine(timestamp(), json()),
    }));
} catch (error) {
    console.error(`Cannot write to ${LOG_FILE}, logging to the console only:`, error);
}

module.exports = logger;
