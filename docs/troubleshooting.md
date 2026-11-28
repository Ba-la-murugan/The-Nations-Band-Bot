# Troubleshooting and Log Errors

All bot logs are single-line entries written to `stdout` (`DEBUG`, `INFO`) or `stderr` (`WARN`, `ERROR`). Secrets and control characters are redacted automatically.

---

## Startup errors (`bot/src/config.js` / `bot/src/index.js`)

When any of these appear, the process exits with code `1`.

| Log message | Cause | Fix |
|---|---|---|
| `Startup failed: Missing required setting: AUTH_TOKEN.` | `AUTH_TOKEN` is empty or unset | Run `node dev-secrets/fetch-secrets.js` or set `AUTH_TOKEN` in Render env |
| `Startup failed: Invalid BOT_USER_NO: must be a positive whole number.` | `BOT_USER_NO` is missing, `0`, negative, or non-numeric | Set `BOT_USER_NO` to the bot account's numeric BAND user ID |
| `Startup failed: Missing required setting: CHANNEL_IDS.` | `CHANNEL_IDS` is empty | Add one or more `C-...` channel IDs separated by commas |
| `Startup failed: Invalid CHANNEL_IDS: each ID must match C-<alphanumeric>.` | An entry in `CHANNEL_IDS` does not start with `C-` or contains invalid chars/spaces | Check each ID format (`C-...`) |
| `Startup failed: Invalid ADMIN_USER_NOS: must be a positive whole number.` | An entry in `ADMIN_USER_NOS` is not a positive integer | Use comma-separated numeric BAND user IDs, or leave `ADMIN_USER_NOS` empty |
| `Startup failed: Invalid ALERT_CHANNEL_ID: must match C-<alphanumeric>.` | `ALERT_CHANNEL_ID` is malformed | Use a valid `C-...` channel ID or leave empty |
| `Startup failed: Invalid ALERT_CHANNEL_ID: must also be listed in CHANNEL_IDS.` | `ALERT_CHANNEL_ID` is not in `CHANNEL_IDS` | Add that channel ID to `CHANNEL_IDS` or clear `ALERT_CHANNEL_ID` |
| `Startup failed: Invalid WEIGHT_LIST_URL: ...` (or `WS_URL: ...`) | Wrong URL scheme, embedded credentials, loopback/private/local address, spaces, or malformed URL | Use a public `https://...` URL for `WEIGHT_LIST_URL` and `wss://...` for `WS_URL` |
| `Startup failed: Invalid PORT: must be between 1 and 65535.` | `PORT` is out of range or non-numeric | Set a valid port (`1–65535`) or omit `PORT` |
| `Startup failed: Invalid LOG_LEVEL: must be DEBUG, INFO, WARN, or ERROR.` | Unknown `LOG_LEVEL` value | Set `LOG_LEVEL` to `DEBUG`, `INFO`, `WARN`, or `ERROR` |
| `Startup failed: Cannot read commands.json: ...` or `Invalid commands.json: ...` | `bot/content/commands.json` is missing, invalid JSON, missing required keys, has a non-Clash `baseLinks` URL, or has `leagueSpots` outside `1–50` | Fix `bot/content/commands.json` and run `npm test` to validate |
| `HTTP server failed to start: ...` | `PORT` is already in use or cannot bind | Stop the conflicting process or change `PORT` locally |

---

## WebSocket and login errors (`bot/src/ws/connection.js`)

| Log message | Cause | Fix |
|---|---|---|
| `WS_URL is not configured; skipping BAND WebSocket connection.` | `WS_URL` is empty | Capture the `wss://...` endpoint with `dev-secrets/fetch-secrets.js` and set `WS_URL` |
| `Auth reply for channel <id> carried no sid — check AUTH_TOKEN and BOT_USER_NO in the env` | BAND rejected the `cmd 100` login (expired token or wrong `BOT_USER_NO`) | Run `dev-secrets/fetch-secrets.js` to capture a fresh `AUTH_TOKEN` and verify `BOT_USER_NO`, then update Render env and redeploy |
| `Channel <id> handshake keeps failing — capture a fresh AUTH_TOKEN and check BOT_USER_NO` | 3 consecutive connections closed within 15 seconds; channel enters `re-auth-needed` and `/health` returns `503` | Capture a fresh `AUTH_TOKEN`, verify `BOT_USER_NO` and `WS_URL`, update env, and restart the bot |
| `Channel <id> failed to connect, retrying...` / `Channel <id> disconnected, retrying...` | Transient network drop or BAND closed a socket | Normal if followed by `Channel <id> connected`; if it persists > 10m, `/health` triggers `503` |
| `WebSocket error for channel <id>: ...` | Network/TLS/socket error on that channel | Check `WS_URL`, internet connectivity, and whether BAND is reachable |
| `Failed to send <auth\|subscribe\|heartbeat\|chat> frame for channel <id>: ...` | Synchronous socket write failure while sending a WebSocket frame | Transient socket teardown before `close` event; bot logs and waits for reconnect |
| `Cannot send to <id> — channel WebSocket not connected` | Reply attempted while socket was closed | Wait for reconnect; check `!status` |
| `Cannot send to <id> — handshake has not returned a session yet` | Reply attempted before `cmd 10100` `sid` arrived | Wait for `Channel <id> connected` |
| `[CHAT] ignored channel mismatch on <id>` | Frame arrived claiming a different `channelId` than the socket's channel | Safe guard; no action needed unless persistent |
| `Error handling chat message for <id>: ...` | Unhandled exception inside a command handler | Inspect the error text and add a regression test for the failing input |

---

## Rate-limit and frame-guard logs (`DEBUG` level)

Set `LOG_LEVEL=DEBUG` temporarily if replies are unexpectedly quiet:

| Log message | Cause |
|---|---|
| `[COOLDOWN] dropped <cmd> for user <userNo>` | Same user repeated the same command within 5 seconds |
| `[RATELIMIT] channel <id> over cap — dropped a reply` | Channel hit 10 outgoing bot replies in the last 60 seconds |
| `[RAW] oversized frame ignored` | Incoming WebSocket frame exceeded 64 KB |
| `[CHAT] ignored malformed frame for cmd:<cmd>` | Chat frame exceeded 10,000 chars, lacked valid `uno`/`msg`/`channelId`, etc. |
| `[OTHER] cmd:<cmd>` | Unrecognized non-chat BAND control frame (safely ignored) |

---

## Database errors (`bot/src/store.js` / `bot/src/index.js`)

| Log message | Cause | Fix |
|---|---|---|
| `Database unavailable at startup; continuing with commands.json defaults.` | D1 was unreachable or rejected credentials during boot; bot stays online with default texts | Check `D1_ACCOUNT_ID`, `D1_DATABASE_ID`, `D1_API_TOKEN`, and Cloudflare status |
| `Ignored invalid stored override '<name>'.` | A stored `texts` row failed URL, key, control-character, or length validation on startup | Inspect the `texts` table in D1 and reset or overwrite the affected entry with `!settext` / `!setlink` |
| `Failed to read master1_th setting; using fallback: ...` | Transient D1 error reading `master1_th`; watcher keeps the previous value and chat handlers default to `18` | Check D1 health and `/health` |
| `Database request timed out.` | Cloudflare D1 REST call exceeded the `10s` timeout | Transient network latency; if persistent > 10m, `/health` reports `503` |
| `Database request failed due to a network error.` | DNS/TLS/connectivity failure reaching `api.cloudflare.com` | Check Render outbound network or Cloudflare status |
| `Database request failed with HTTP <status>.` | Cloudflare returned non-2xx (`401`/`403` bad token, `404` wrong account/DB ID, `5xx` outage) | Verify `D1_ACCOUNT_ID`, `D1_DATABASE_ID`, and `D1_API_TOKEN` (`D1:Edit` scope) |
| `Database returned malformed JSON.` / `Database returned unexpected row format.` | Unexpected upstream payload from proxy/API | Retry; inspect Cloudflare API status if repeated |
| `Database query rejected (code: <code>).` / `Database statement failed.` | SQLite/D1 returned `success: false` (e.g. constraint or permission issue) | Verify the token has `D1:Edit` permission on the dedicated account |

---

## Game data errors (`bot/src/clash.js`)

| Log message | Cause | Fix |
|---|---|---|
| `Clash API clan request timed out.` / `Clash API cwl_group request timed out.` | RoyaleAPI proxy or Clash API took longer than `10s` | Transient upstream latency; background timer keeps older cached data |
| `Clash API clan request failed due to a network error.` | DNS/TLS/connectivity failure reaching `cocproxy.royaleapi.dev` | Check outbound network connectivity and RoyaleAPI proxy availability |
| `Clash API clan failed with HTTP <status>.` | Non-200/404 status (`403` bad/IP-mismatched `COC_API_TOKEN`, `429` rate limit, `5xx` maintenance) | Verify `COC_API_TOKEN` is allowlisted for the RoyaleAPI proxy IP (`45.79.218.79`) |
| `Clash API clan returned malformed JSON.` / `Clash API clan response failed shape validation.` | Unexpected or incomplete upstream API payload | Treated as a failed read; older cached data stays intact |
| `Missed CWL full alert for <clan> (<league>): alert chat disconnected for over 10 minutes.` | `ALERT_CHANNEL_ID` chat stayed disconnected for >10 minutes after a clan locked | Check `!status`, `WS_URL`, and `AUTH_TOKEN` for the alert channel |
| `Failed to persist CWL clan lock: ...` / `Failed to persist full alert timestamp: ...` | D1 write failed after lock check or alert send | Check D1 health and `/health`; in-memory tracking prevents duplicate alerts in the same run |

---

## Token script errors (`dev-secrets/fetch-secrets.js`)

| Error message | Cause | Fix |
|---|---|---|
| `Missing dependency: install puppeteer-core inside dev-secrets/ first...` | `puppeteer-core` is not installed in `dev-secrets/` | Run `npm --prefix dev-secrets install puppeteer-core@25.17.0` |
| `Brave was not found. Set BRAVE_PATH to the full path of brave.exe.` | Brave executable path in `dev-secrets/config.json` (or default path) does not exist | Copy Executable Path from `brave://version` into `dev-secrets/config.json` |
| `The configured userDataDir does not exist...` | `userDataDir` in `dev-secrets/config.json` is wrong | Check Profile Path at `brave://version` and use its parent `User Data` folder |
| `Please close all Brave windows and try again.` | Brave is still open and holding the profile lock | Close all Brave windows completely (including background tray processes) and re-run |
| `No BAND authentication handshake was detected within 60 seconds...` | Profile is not logged into BAND or no chat opened within 60s | Log into the bot account in that Brave profile, click into a chat when Brave opens, and retry |

---

## War weight list errors (`bot/src/weight.js`)

| Log message | Cause | Fix |
|---|---|---|
| `War weight list download failed (timeout).` | `WEIGHT_LIST_URL` took longer than `10s` to respond | Check Google Sheets availability and retry `!checkweight` |
| `War weight list download failed (HTTP <status>).` | Export link returned non-2xx (`401`/`403` private sheet, `404` bad URL) | Share/publish the Google Sheet as CSV/TSV export link and update `WEIGHT_LIST_URL` |
| `War weight list download failed (exceeds 2 MB limit).` | Downloaded response exceeded the `2 MB` cap | Export only the active tab/range (`gid=...`) instead of an oversized workbook |
| `War weight list download failed (received HTML instead of CSV/TSV).` | Link points to a Google login or HTML view page instead of raw CSV/TSV | Change `/edit` URL to `/export?format=csv` (or published `output=csv`) |
| `War weight list download failed (network error).` / `(non-HTTPS or unsafe redirect).` / `(too many redirects).` | DNS/TLS failure, blocked loopback/private/HTTP redirect target, missing `Location`, or >5 redirect hops | Verify the public HTTPS Google Sheets export URL and network connectivity |
