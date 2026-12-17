require('dotenv').config();
const WebSocket = require('ws');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const logger = require('./logger');

// Environmental variables
const PORT = process.env.PORT || 8080;
const MUD_SERVER_ADDRESS = process.env.MUD_SERVER_ADDRESS;
const MUD_SERVER_PORT = process.env.MUD_SERVER_PORT;
const PING_INTERVAL = parseInt(process.env.PING_INTERVAL) || 30000;
// How long to stay connected to the MUD, in ms, after losing the browser.
// Setting these to 0 turns resuming off.
const RESUME_TIMEOUT = Number(process.env.RESUME_TIMEOUT ?? 5 * 60 * 1000);
// The same, after the page was closed. A reload looks identical to closing the
// tab, so this is just long enough for the page to come back.
const RELOAD_TIMEOUT = Number(process.env.RELOAD_TIMEOUT ?? 30 * 1000);

const MAX_PAUSED_SESSIONS = 50;
const MAX_RECENT_OUTPUT = 100000; // Characters of MUD output kept per session

// Close codes that tell the browser which link failed. Keep these in sync with
// src/describeClose.ts in the webclient.
const CLOSE_MUD_ENDED = 4000;
const CLOSE_MUD_ERROR = 4001;
const CLOSE_MUD_UNREACHABLE = 4002;
const CLOSE_RESTARTING = 1012;

// WebSocket subprotocols. The client offers 'mud.new' with 'token.<secret>' for
// a new session and, if it had one before, 'mud.resumed' with 'resume.<secret>'.
// Our choice tells it which it got. The secrets go here and not in the URL
// because URLs end up in access logs, and a secret gives access to a logged-in
// character. Never log them.
const PROTOCOL_NEW = 'mud.new';
const PROTOCOL_RESUMED = 'mud.resumed';

// Causes that are part of normal use. Anything else is logged as a warning.
const NORMAL_CAUSES = ['client-closed', 'mud-closed', 'proxy-shutdown'];

// Create an HTTP server
const server = http.createServer();
server.listen(PORT, 'localhost', () => {
    logger.info('Proxy started', { port: PORT, mud: `${MUD_SERVER_ADDRESS}:${MUD_SERVER_PORT}` });
});

// Every open MUD connection, by its secret token
const sessions = new Map();

// Pass the HTTP server to the WebSocket.Server constructor
const wss = new WebSocket.Server({
    server,
    // Runs right before the 'connection' event, if the client offered any
    handleProtocols: (protocols, req) => {
        const offered = [...protocols].join(' ');
        req.sessionToken = offered.match(/\btoken\.([0-9a-f]{32})\b/)?.[1];
        req.resumedSession = sessions.get(offered.match(/\bresume\.([0-9a-f]{32})\b/)?.[1]);
        if (req.resumedSession) return PROTOCOL_RESUMED;
        return protocols.has(PROTOCOL_NEW) ? PROTOCOL_NEW : false;
    },
});

// Short identifiers sent by the client. Anything else is ignored, since this
// comes from the query string and ends up in the logs.
function tag(value) {
    return /^[\w-]{1,32}$/.test(value || '') ? value : undefined;
}

function secondsSince(time) {
    return time ? Math.round((Date.now() - time) / 1000) : null;
}

function levelFor(cause) {
    return NORMAL_CAUSES.includes(cause) ? 'info' : 'warn';
}

wss.on('connection', (ws, req) => {
    // The server only listens on localhost, so every connection comes through
    // Nginx, which sets X-Real-IP to the visitor's address (resolved from
    // Cloudflare's CF-Connecting-IP). Fall back to the socket address if absent.
    const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
    const params = new URLSearchParams(req.url.split('?')[1]);

    if (req.resumedSession) {
        resumeSession(req.resumedSession, ws, ip, params);
    } else {
        attachClient(openSession(ip, req, params), ws);
    }
});

// Connect to the MUD. The session lasts as long as this connection does, and
// can be handed from one WebSocket to another.
function openSession(ip, req, params) {
    // The client picks the ID so it can show the same one to the user. After an
    // unexpected disconnect it also says which session it lost and why it
    // thinks that happened.
    const id = tag(params.get('session')) || crypto.randomUUID().slice(0, 8);
    const resumable = Boolean(req.sessionToken) && !sessions.has(req.sessionToken);
    const session = {
        key: resumable ? req.sessionToken : Symbol(id),
        resumable,
        log: logger.child({ session: id }),
        ip,
        ws: null, // null while paused
        mud: new net.Socket(),
        openedAt: Date.now(),
        pausedAt: null,
        pauseTimer: null,
        ended: false,
        lastMudData: null,
        lastClientData: null,
        lastPong: null,
        bytesFromMud: 0,
        bytesFromClient: 0,
        // The end of the MUD's output, and how many characters there were in all
        recentOutput: '',
        outputLength: 0,
    };
    sessions.set(session.key, session);
    const { log, mud } = session;

    log.info('Client connected', {
        ip,
        userAgent: req.headers['user-agent'],
        previousSession: tag(params.get('prev')),
        previousCause: tag(params.get('prevCause')),
    });

    let mudConnected = false;
    mud.connect(MUD_SERVER_PORT, MUD_SERVER_ADDRESS, () => {
        mudConnected = true;
        log.info('Connected to MUD', {
            mudAddress: mud.remoteAddress,
            connectMs: Date.now() - session.openedAt,
        });
    });

    mud.setKeepAlive(true);

    mud.on('data', (data) => {
        const text = data.toString();
        session.lastMudData = Date.now();
        session.bytesFromMud += data.length;
        session.outputLength += text.length;
        session.recentOutput = (session.recentOutput + text).slice(-MAX_RECENT_OUTPUT);
        log.debug('Data from MUD', { bytes: data.length });
        sendToClient(session, text);
    });

    // The MUD hung up on us: the player quit, or the MUD booted them or shut down
    mud.on('end', () => {
        endSession(session, 'mud-closed');
        session.ws?.close(CLOSE_MUD_ENDED, 'MUD closed the connection');
    });

    mud.on('error', (error) => {
        const errorCode = String(error.code || 'unknown error');
        log.warn('MUD connection error', { errorCode, error: error.message });
        endSession(session, mudConnected ? 'mud-error' : 'mud-unreachable', { errorCode });
        session.ws?.close(mudConnected ? CLOSE_MUD_ERROR : CLOSE_MUD_UNREACHABLE, errorCode);
    });

    return session;
}

function sendToClient(session, text) {
    session.ws?.send(text, (error) => {
        if (error) {
            session.log.debug('Could not send to client', { error: error.message });
        }
    });
}

// Make this WebSocket the one that the session talks to
function attachClient(session, ws) {
    const { log, mud } = session;
    session.ws = ws;
    ws.isAlive = true;

    ws.on('pong', () => {
        ws.isAlive = true;
        session.lastPong = Date.now();
    });

    ws.on('message', (message) => {
        if (session.ended) return;
        session.lastClientData = Date.now();
        session.bytesFromClient += message.length;
        // Log sizes only: messages include the player's password
        log.debug('Data from client', { bytes: message.length });
        mud.write(message.toString(), (error) => {
            if (error) {
                log.debug('Could not send to MUD', { error: error.message });
            }
        });
    });

    ws.on('close', (code, reason) => {
        // Not a disconnect if the session is over or has moved to a new WebSocket
        if (session.ended || session.ws !== ws) return;
        session.ws = null;

        // 1006 means the connection vanished without a WebSocket close frame
        let cause = code === 1006 ? 'client-lost' : 'client-closed';
        if (ws.timedOut) cause = 'client-ping-timeout';
        const details = { closeCode: code, closeReason: reason.toString() || undefined };

        const holdMs = holdTime(session, code);
        if (holdMs) {
            pauseSession(session, holdMs, cause, details);
        } else {
            endSession(session, cause, details);
        }
    });

    ws.on('error', (error) => {
        log.warn('WebSocket error', { errorCode: error.code, error: error.message });
    });
}

// How long to wait for a browser that disconnected with this code to come back
function holdTime(session, closeCode) {
    // If the player never sent anything, there's nothing worth resuming
    if (!session.resumable || !session.bytesFromClient) return 0;
    const paused = [...sessions.values()].filter((other) => other.pausedAt).length;
    if (paused >= MAX_PAUSED_SESSIONS) return 0;
    if (closeCode === 1006) return RESUME_TIMEOUT;
    if (closeCode === 1001) return RELOAD_TIMEOUT; // The page was closed or reloaded
    return 0;
}

// Stay connected to the MUD without a browser, in case it comes back
function pauseSession(session, holdMs, cause, details) {
    session.pausedAt = Date.now();
    session.pauseTimer = setTimeout(() => endSession(session, cause, details), holdMs);
    session.log.log(levelFor(cause), 'Session paused', {
        cause,
        ...details,
        ip: session.ip,
        holdSec: holdMs / 1000,
        secSincePong: secondsSince(session.lastPong),
    });
}

function resumeSession(session, ws, ip, params) {
    // Work out what the browser missed. This can be more than what arrived while
    // paused, since it takes a while to notice that a connection is dead. A
    // reloaded page has received nothing, so it gets everything we still have.
    const received = Math.max(0, parseInt(params.get('received')) || 0);
    const missed = Math.max(0, session.outputLength - received);
    const replayed = Math.min(missed, session.recentOutput.length);

    session.log.info('Session resumed', {
        ip,
        ipChanged: ip !== session.ip,
        pausedSec: secondsSince(session.pausedAt), // null if we hadn't noticed the disconnect
        browserCause: tag(params.get('prevCause')),
        replayed,
        unavailable: received ? missed - replayed : 0,
    });

    clearTimeout(session.pauseTimer);
    session.pausedAt = null;
    session.ip = ip;
    const oldWs = session.ws;
    attachClient(session, ws);
    oldWs?.terminate();

    // Count from where the browser is now, even if we couldn't replay everything
    session.outputLength = received + replayed;
    if (replayed) {
        sendToClient(session, session.recentOutput.slice(-replayed));
    }
}

// Closing one side makes the other side close too, so only the first call says
// what really ended the session.
function endSession(session, cause, details) {
    if (session.ended) return;
    session.ended = true;
    clearTimeout(session.pauseTimer);
    sessions.delete(session.key);
    session.log.log(levelFor(cause), 'Session ended', {
        cause,
        ...details,
        ip: session.ip,
        durationSec: secondsSince(session.openedAt),
        pausedSec: secondsSince(session.pausedAt),
        secSinceMudData: secondsSince(session.lastMudData),
        secSinceClientData: secondsSince(session.lastClientData),
        secSincePong: secondsSince(session.lastPong),
        bytesFromMud: session.bytesFromMud,
        bytesFromClient: session.bytesFromClient,
    });
    session.mud.end();
}

// Interval to check if clients are still alive
const interval = setInterval(function ping() {
    wss.clients.forEach(function each(ws) {
        if (ws.isAlive === false) {
            ws.timedOut = true;
            return ws.terminate();
        }

        ws.isAlive = false;
        ws.ping();
    });
}, PING_INTERVAL);

// Cleanup on server close
wss.on('close', function close() {
    clearInterval(interval);
});

// Tell clients about a restart, so it doesn't look like a network failure
let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Proxy shutting down', { signal, sessions: sessions.size });
    sessions.forEach((session) => {
        endSession(session, 'proxy-shutdown');
        session.ws?.close(CLOSE_RESTARTING, 'Proxy restarting');
    });
    server.close();
    // Leave a moment for close frames and log lines to be written
    setTimeout(() => process.exit(0), 1000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
