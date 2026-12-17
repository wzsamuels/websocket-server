A simple websocket server that acts as a proxy for frontend clients.

## Settings

Set these as environment variables or in `.env`.

| Variable | Default | |
|---|---|---|
| `MUD_SERVER_ADDRESS`, `MUD_SERVER_PORT` | | The MUD to connect to (required) |
| `PORT` | `8080` | Port to listen on (localhost only) |
| `PING_INTERVAL` | `30000` | How often to check that clients are alive, in ms |
| `RESUME_TIMEOUT` | `300000` | How long to hold a session after losing the browser, in ms (`0` for never) |
| `RELOAD_TIMEOUT` | `30000` | The same, after the page was closed or reloaded |
| `LOG_DIR` | `logs/` next to `server.js` | Where log files go |
| `LOG_LEVEL` | `info` | `debug` also logs the size of every message |
| `LOG_MAX_SIZE` | `5242880` | Rotate when a file reaches this many bytes |
| `LOG_MAX_FILES` | `10` | How many files to keep |

## Resuming sessions

When the browser's connection drops, the proxy stays connected to the MUD for
`RESUME_TIMEOUT`, so the player stays logged in. If the browser comes back in
time, it gets the same session and any output it missed. Reloading the page
works too, within `RELOAD_TIMEOUT`.

Sessions are kept in memory, so restarting the proxy ends them all. Resuming
requires a secret that only the browser tab has; a session ID isn't enough.

## Diagnosing disconnects

`logs/proxy.log` is the newest log file; `proxy1.log`, `proxy2.log` and so on are
older. Each line is a JSON object. Message contents are never logged, because
they include passwords.

Every connection has a session ID, which the web client shows when it
disconnects. To see everything about one session:

    grep -h SESSION_ID logs/*.log

To list every bad disconnect:

    grep -hE '"Session (paused|ended)"' logs/*.log | grep '"warn"'

`Session paused` means the browser is gone but might return. It is followed by
either `Session resumed` or `Session ended`. The `cause` in the paused and ended
lines says which link failed first:

| Cause | What happened | Where |
|---|---|---|
| `client-closed` | The browser closed the connection (tab closed, page reloaded) | Normal |
| `mud-closed` | The MUD hung up (quit, booted, or the MUD shut down) | MUD |
| `proxy-shutdown` | The proxy was stopped or restarted | Proxy |
| `mud-unreachable` | Could not connect to the MUD; see `errorCode` | Proxy to MUD |
| `mud-error` | The connection to the MUD broke; see `errorCode` | Proxy to MUD |
| `client-lost` | The browser's connection vanished without a goodbye | Browser to proxy |
| `client-ping-timeout` | The browser stopped answering pings (asleep, offline, changed networks) | Browser to proxy |

`Session resumed` has the cause as the browser saw it (`browserCause`), and
`ipChanged` is true if the user changed networks. If the browser comes back too
late to resume, its new `Client connected` line has the `previousSession` it lost
and the `previousCause` instead.

A `Proxy started` line with no `Proxy shutting down` before it means the proxy
crashed or was killed.
