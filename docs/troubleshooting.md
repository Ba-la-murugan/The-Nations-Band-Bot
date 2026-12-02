# Troubleshooting and Log Errors

All bot logs are single-line entries written to `stdout` (`DEBUG`, `INFO`) or `stderr` (`WARN`, `ERROR`). Secrets and control characters are redacted automatically.

Quick triage order: `docker compose ps` → `just logs` → container `/live` → container `/health` → chat `!status`.

---

## Startup errors (`bot/src/config.js` / `bot/src/index.js`)

When any of these appear, the process prints `[ERROR] Startup failed: ...` and exits with code `1`.

| Log message | Cause | Fix |
|---|---|---|
| `Missing required setting: BOT_USER_NO.` | `BOT_USER_NO` is unset | Set it to the bot account's numeric BAND user number |
| `Invalid BOT_USER_NO: must be a positive whole number.` | `0`, negative, or non-numeric | Use the numeric BAND user number only |
| `Missing required setting: CHANNEL_IDS.` | `CHANNEL_IDS` is empty | Add one or more `C-...` chat IDs separated by commas |
| `Invalid CHANNEL_IDS: each ID must match C-<alphanumeric>.` | An entry does not start with `C-` or contains invalid characters/spaces | Check every ID |
| `Missing required setting: BROWSER_URL.` | `puppeteer` mode without `BROWSER_URL` | Set `http://browser:9222` locally or the shared browser address on the VPS |
| `Invalid BROWSER_URL: ...` | Not an `http(s)` URL, contains spaces/control characters, or has embedded credentials | Use a plain internal URL such as `http://browser:9222` |
| `Missing required setting: SESSION_ENCRYPTION_KEY.` | `puppeteer` mode without the session key | Set a long random string (16+ characters) |
| `Invalid SESSION_ENCRYPTION_KEY: must be at least 16 characters.` | Key too short | Use 16+ characters; changing it invalidates the saved session |
| `Missing required setting: AUTH_TOKEN.` | `BAND_TRANSPORT=ws` without a token | Capture a fresh token, or switch back to `puppeteer` |
| `Invalid BAND_TRANSPORT: must be puppeteer or ws.` | Typo in `BAND_TRANSPORT` | Use exactly `puppeteer` or `ws` |
| `Invalid ADMIN_USER_NOS: must be a positive whole number.` | An entry is not a positive integer | Use comma-separated numeric BAND user IDs, or leave it empty |
| `Invalid ALERT_CHANNEL_ID: must match C-<alphanumeric>.` | Malformed alert chat ID | Use a valid `C-...` ID or leave it empty |
| `Invalid ALERT_CHANNEL_ID: must also be listed in CHANNEL_IDS.` | The alert chat is not watched by the bot | Add that ID to `CHANNEL_IDS` or clear `ALERT_CHANNEL_ID` |
| `Invalid DATABASE_URL: must use postgres:// or postgresql://.` (or `...must include a host / database name`) | Malformed connection URL | Copy the URL from Dokploy/Compose; it must include host and database name |
| `Invalid WEIGHT_LIST_URL: ...` / `Invalid HEARTBEAT_URL: ...` / `Invalid WS_URL: ...` | Wrong scheme, embedded credentials, private/local host, spaces, or malformed URL | Public `https://` for the first two; `wss://` for `WS_URL` |
| `Invalid PORT: must be between 1 and 65535.` | Out-of-range or non-numeric port | Set a valid port or omit `PORT` |
| `Invalid LOG_LEVEL: must be DEBUG, INFO, WARN, or ERROR.` | Unknown level | Use one of the four levels |
| `Cannot read commands.json: ...` / `Invalid commands.json: ...` | Missing/invalid content file, non-Clash `baseLinks` URL, or `leagueSpots` outside `1–50` | Fix `bot/content/commands.json`; `npm test` validates it |
| `HTTP server failed to start: ...` | `PORT` in use, cannot bind, or a migration was rejected | Free the port, or fix the migration file named in the message |

---

## Database and migration errors (`bot/src/store.js` / `bot/src/index.js`)

| Log message | Cause | Fix |
|---|---|---|
| `Database unavailable at startup; continuing with commands.json defaults.` | Postgres was unreachable or rejected the credentials at boot; the bot stays online with default texts | Check `DATABASE_URL`, that the `db` container is healthy, and that schema `bot` exists (`just db-setup`) |
| `Migration failed: 002_band_session.sql.` | The database rejected a migration file | Fix the SQL in a **new** migration (never edit an applied one) and restart |
| `Migration rejected by the database: <file>` | Same as above; the process stops so the schema never runs half-applied | Read the Postgres error above that line, then add a corrective migration |
| `Cannot read migration file: <file>` | The file is missing from the image/working copy | Check `bot/migrations/` and that the image copies it |
| `Database connection dropped.` | The pool lost an idle connection (restart, failover, network) | Usually self-healing; if it repeats, check the database container |
| `Database request failed (code: 28P01).` | Wrong password in `DATABASE_URL` | Update the URL/secret |
| `Database request failed (code: 3D000).` | The database name does not exist | Use the shared `nations` database |
| `Database request failed (code: ECONNREFUSED).` | Nothing is listening (container down, wrong host/port) | Start the database; check `DATABASE_URL` host (`db` inside Compose) |
| `Database request failed (code: 53300).` | Too many connections | Check for a connection leak or a second bot instance |
| `Database request failed (code: 57P01/57P02/57P03).` | The database is shutting down, starting up, or restarting | Wait for the health check to pass |
| `Database query rejected (code: <sqlstate>).` | A constraint, type, or permission error (for example `42501` missing grant) | Read the SQLSTATE; grants live in `bot/db/site-user.sql`, never hand-granted |
| `Ignored invalid stored override '<name>'.` | A saved text or base link failed validation on startup | Overwrite or reset it with `!settext` / `!setlink` |
| `Failed to read master1_th setting; using fallback: ...` | The `settings` read failed; the watcher keeps its last value | Check database health |
| `Failed to persist CWL clan lock: ...` / `Failed to persist full alert timestamp: ...` | A write failed after the lock/send decision | Check database health; in-memory tracking prevents duplicate alerts in the same run |

---

## Browser transport errors (`bot/src/transport/puppeteer.js`)

| Log message | Cause | Fix |
|---|---|---|
| `puppeteer-core is not installed; BAND_TRANSPORT=ws is the fallback.` | The dependency is missing from the image | Rebuild the image (`just build`); `puppeteer-core` is pinned in `bot/package.json` |
| `Connecting to the shared Chromium container...` | Normal start; followed by a ready line or an error | No action if the ready line follows |
| `BAND browser connection failed: ...` | `BROWSER_URL` unreachable, browser container down, or CDP refused | Check the `browser` container and that both share a network |
| `Retrying BAND browser connection in Ns...` | Automatic backoff after a failed connect (2s doubling to 60s + jitter) | Fix the browser container; the bot retries by itself |
| `BAND session is not signed in - capture fresh cookies with dev-secrets.` | The restored session is expired | Capture and import a fresh BAND session |
| `Saved BAND session restored.` | Normal: encrypted cookies were applied | No action |
| `Could not apply the saved BAND cookies.` / `...the saved BAND localStorage.` | A cookie or storage entry was rejected by Chromium | Re-import the session; the bot continues without them |
| `BAND browser transport ready for N chat(s).` | Normal: the tab is listening to every configured chat | No action |
| `Cannot send to <chat> - chat is not connected` | A reply was queued while the page was not ready | Usually transient; check `!status` |
| `BAND session expired while sending; capture fresh cookies with dev-secrets.` | BAND redirected the send to a login page | Import a fresh session |
| `Failed to send a reply to <chat>: ...` | The composer was not found or the send timed out (`20s`) | Check for a BAND UI change; selectors live in one place in the transport |
| `BAND browser disconnected; exiting so Dokploy restarts the bot.` | The shared Chromium container disappeared | The process exits `1` on purpose; let Dokploy restart it and verify the browser container |
| `BAND transport has already been started.` | `connect()` called twice (should not happen in normal runs) | Report it; one `connect()` per process |

---

## Session errors (`bot/src/transport/session.js`)

| Log message | Cause | Fix |
|---|---|---|
| `Saved BAND session could not be read; a fresh capture is needed.` | Ciphertext was tampered with, or `SESSION_ENCRYPTION_KEY` changed | Re-import the session with the current key |
| `Saved BAND session is unavailable right now.` | The database could not be read at startup | Check database health; the bot waits for the next save cycle |
| `Could not save the BAND session.` | A write to `bot.band_session` failed | Check database health and grants for the bot's own role |

---

## Heartbeat errors (`bot/src/heartbeat.js`)

| Log message | Cause | Fix |
|---|---|---|
| `Heartbeat ping failed; Healthchecks.io will alert if this continues.` | The ping URL refused the request, timed out (`10s`), or redirected | Check `HEARTBEAT_URL` and Healthchecks.io status; redirects are refused on purpose |
| `Heartbeat skipped: BAND session or Postgres is not healthy.` | `/health` is not `ok`, so no ping is sent (this is the intended safety behavior) | Fix the underlying BAND/database problem |
| No heartbeat log at all | `HEARTBEAT_URL` is empty | Configure it if you want the external check |

---

## WebSocket fallback errors (`bot/src/ws/connection.js`, `BAND_TRANSPORT=ws`)

| Log message | Cause | Fix |
|---|---|---|
| `WS_URL is not configured; skipping BAND WebSocket connection.` | `WS_URL` is empty in `ws` mode | Capture the `wss://...` endpoint with the local token script |
| `Auth reply for channel <id> carried no sid — check AUTH_TOKEN and BOT_USER_NO in the env` | BAND rejected the `cmd 100` login (expired token or wrong user number) | Capture a fresh `AUTH_TOKEN`, verify `BOT_USER_NO`, update the env, restart |
| `Channel <id> handshake keeps failing — capture a fresh AUTH_TOKEN and check BOT_USER_NO` | 3 consecutive connections closed within 15 seconds; the chat enters `re-auth-needed` and `/health` returns `503` | Capture a fresh token and restart |
| `Channel <id> failed to connect, retrying...` / `Channel <id> disconnected, retrying...` | Transient network drop or BAND closed the socket | Normal if followed by `connected`; persistent > 10m triggers `503` |
| `WebSocket error for channel <id>: ...` | Network/TLS/socket error | Check connectivity and `WS_URL` |
| `Failed to send <auth\|subscribe\|heartbeat\|chat> frame for channel <id>: ...` | Synchronous socket write failure | Transient teardown; the bot waits for reconnect |
| `Cannot send to <id> — handshake has not returned a session yet` | A reply arrived before `cmd 10100` `sid` | Wait for `Channel <id> connected`; check `!status` |
| `[CHAT] ignored channel mismatch on <id>` | A frame claimed a different channel than the socket's | Safe guard; only a problem if it repeats constantly |
| `Error handling chat message for <id>: ...` | An unhandled exception in a command handler | Inspect the error text and add a regression test |

---

## Game data errors (`bot/src/clash.js`)

| Log message | Cause | Fix |
|---|---|---|
| `Clash API clan request timed out.` / `Clash API cwl_group request timed out.` | RoyaleAPI proxy or Clash API took longer than `10s` | Transient; the 2-minute watcher keeps the previous cached data |
| `Clash API clan request failed due to a network error.` | DNS/TLS/connectivity failure reaching `cocproxy.royaleapi.dev` | Check outbound network and proxy availability |
| `Clash API clan failed with HTTP <status>.` | `403` bad/IP-mismatched `COC_API_TOKEN`, `429` rate limit, `5xx` maintenance | Verify the token is allowlisted for the RoyaleAPI proxy IP (`45.79.218.79`) |
| `Clash API clan returned malformed JSON.` / `...response failed shape validation.` | Unexpected upstream payload | Treated as a failed read; cached data stays intact |
| `Missed CWL full alert for <clan> (<league>): alert chat disconnected for over 10 minutes.` | `ALERT_CHANNEL_ID` stayed disconnected after a clan locked | Check `!status` and the alert chat's browser tab |
| `Initial CWL refresh failed: ...` / `Periodic CWL refresh failed: ...` | The watcher's first or periodic refresh failed | Usually the Clash token or the database; `!cwlclans` keeps the last cache |

---

## War weight list errors (`bot/src/weight.js`)

| Log message | Cause | Fix |
|---|---|---|
| `War weight list download failed (timeout).` | `WEIGHT_LIST_URL` took longer than `10s` | Check Google Sheets availability and retry `!checkweight` |
| `War weight list download failed (HTTP <status>).` | `401`/`403` private sheet, `404` bad URL | Publish the sheet and use its CSV/TSV export link |
| `War weight list download failed (exceeds 2 MB limit).` | The response is larger than `2 MB` | Export only the active tab/range (`gid=...`) |
| `War weight list download failed (received HTML instead of CSV/TSV).` | The URL points to a login or view page | Use `/export?format=csv` or published `output=csv` |
| `War weight list download failed (network error).` / `(non-HTTPS or unsafe redirect).` / `(too many redirects).` | DNS/TLS failure, blocked loopback/private/HTTP redirect, missing `Location`, or more than 5 hops | Use a public HTTPS export URL |

---

## Rate-limit and frame-guard logs (`DEBUG` level)

Set `LOG_LEVEL=DEBUG` temporarily if replies are unexpectedly quiet:

| Log message | Cause |
|---|---|
| `[COOLDOWN] dropped <cmd> for user <userNo>` | The same user repeated the same command within 5 seconds |
| `[RATELIMIT] channel <C-id> over cap - dropped a reply` | The chat hit 10 outgoing bot replies in the last 60 seconds |
| `[RAW] oversized frame ignored` | An incoming frame exceeded 64 KB (`ws` mode) |
| `[CHAT] ignored malformed frame for cmd:<cmd>` | A chat frame exceeded 10,000 characters or lacked valid fields |
| `[OTHER] cmd:<cmd>` | An unrecognized BAND control frame (safely ignored) |
