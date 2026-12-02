# Configuration, Content, Database, and HTTP Endpoints

At startup, `bot/src/config.js` loads `bot/.env` (if present) via `dotenv` (`quiet: true`), validates every environment setting, validates `bot/content/commands.json`, registers all secret values with the logger for redaction, and freezes the resulting config object.

If **any** startup check fails, the process prints one sanitized `[ERROR] Startup failed: ...` line and exits with code `1`.

---

## Environment variables

See `bot/.env.example` for a safe placeholder template.

| Variable | Required? | Format & validation rules | Default | Secret? |
|---|---|---|---|---|
| `BAND_TRANSPORT` | No | `puppeteer` or `ws` (the WebSocket-only fallback) | `puppeteer` | No |
| `BOT_USER_NO` | Yes | Positive safe integer (`^\d+$`, `> 0`) | — | No |
| `CHANNEL_IDS` | Yes | Comma-separated list of `C-<alphanumeric>` IDs; duplicates are deduplicated | — | No |
| `BROWSER_URL` | Yes in `puppeteer` mode | `http://` or `https://` URL with no embedded credentials (local Docker: `http://browser:9222`) | `""` | No |
| `SESSION_ENCRYPTION_KEY` | Yes in `puppeteer` mode | At least `16` characters, no control characters | `""` | Yes |
| `AUTH_TOKEN` | Yes in `ws` mode | Non-empty string, no control characters (`\u0000–\u001f`, `\u007f`) | `""` | Yes |
| `WS_URL` | In `ws` mode | Empty, or a valid `wss://` URL with no spaces or control characters. When empty, the HTTP server runs and WebSocket connections are skipped with a warning | `""` | No |
| `ADMIN_USER_NOS` | No | Comma-separated positive safe integers; empty means no admins | `[]` (no admins) | No |
| `ALERT_CHANNEL_ID` | No | Empty, or one `C-<alphanumeric>` ID that **must also appear in `CHANNEL_IDS`** | `""` | No |
| `PORT` | No | Integer from `1` to `65535` (the container sets `8080`) | `3000` | No |
| `LOG_LEVEL` | No | Case-insensitive: `DEBUG`, `INFO`, `WARN`, or `ERROR` | `INFO` | No |
| `COC_API_TOKEN` | For CWL/game data | Non-empty string with no control characters | `""` | Yes |
| `DATABASE_URL` | For any database feature | `postgres://` or `postgresql://` URL with a host and a database name, no spaces or control characters | `""` | Yes |
| `WEIGHT_LIST_URL` | No | Empty, or a public `https://` URL (no embedded credentials, localhost/local hostnames, or loopback/private/link-local/metadata IP addresses) with no spaces or control characters | `""` | Yes |
| `HEARTBEAT_URL` | No | Empty, or a public `https://` URL (same public-host rules as `WEIGHT_LIST_URL`) | `""` | Yes |

Notes:

- In `puppeteer` mode the bot authenticates from the saved browser session, so `AUTH_TOKEN` and `WS_URL` are not needed. Switch to `BAND_TRANSPORT=ws` only as a text-only fallback.
- An empty `DATABASE_URL` still boots: the bot answers from `commands.json` and reports `Database: not set up`. Every persistence feature needs it.
- An empty `WEIGHT_LIST_URL` makes `!checkweight` reply that the list is not configured.
- An empty `HEARTBEAT_URL` disables Healthchecks.io pings; the bot keeps running normally.

### Fixed constants in code (`FIXED`)

These values are intentionally not configurable via environment variables:

| Constant | Value | Purpose |
|---|---|---|
| `COC_API_BASE_URL` | `https://cocproxy.royaleapi.dev/v1` | RoyaleAPI Clash of Clans proxy base URL |
| `HEARTBEAT_INTERVAL` | `30000` ms | BAND WebSocket keepalive frame interval |
| `RECONNECT_BASE_DELAY` | `2000` ms | Initial reconnect backoff |
| `RECONNECT_MAX_DELAY` | `60000` ms | Maximum reconnect backoff (+ `0–999` ms jitter) |
| `COOLDOWN_MS` | `5000` ms | Per-user per-command cooldown |
| `MAX_SENDS_PER_MIN` | `10` | Per-channel rolling 60s send limit |
| `MIN_SEND_INTERVAL` | `1500` ms | Minimum delay between outgoing replies |
| `PG_POOL_MAX` | `5` | Postgres pool size |
| `PG_TIMEOUT_MS` | `10000` ms | Postgres connection/statement timeout |
| `PAGE_LOAD_TIMEOUT_MS` | `45000` ms | Browser page navigation timeout |
| `SEND_TIMEOUT_MS` | `20000` ms | Browser composer send timeout |
| `PAGE_RELOAD_INTERVAL` | `6` hours | Periodic chat tab reload |
| `SESSION_SAVE_INTERVAL` | `15` minutes | Re-capture cookies + `localStorage` into Postgres |
| `HEARTBEAT_PING_INTERVAL` | `10` minutes | Healthchecks.io ping interval |
| `HEARTBEAT_TIMEOUT` | `10000` ms | Heartbeat request timeout |

---

## `bot/content/commands.json` schema and startup checks

`bot/src/config.js` validates `bot/content/commands.json` at every boot:

1. Root must be a JSON object containing `responses`, `baseLinks`, and `leagueSpots`.
2. **`responses`** must include non-empty strings or non-empty string arrays for all 6 text commands (`help`, `cwl`, `clans`, `guide`, `bonus`, `fwa`) and non-empty strings for all 5 templates (`linksHeader`, `thSingleFormat`, `thListFormat`, `invalidTh`, `unknownCommand`). An optional `unavailableCommand` string is also supported (falling back to `"Unavailable command. Use !help for list of commands."`).
3. **`baseLinks`** keys must be whole-number Town Hall levels from `8` to `30`, and every URL must:
   - start with `https://link.clashofclans.com/` and include a non-empty path or query
   - contain no whitespace or control characters
   - be at most `300` characters long
4. **`leagueSpots`** must include `"default"` and every value must be an integer from `1` to `50`.

---

## Postgres schema and grants

The bot owns schema `bot` inside the shared `nations` database. Migrations are **add-only**: never edit an applied file, add the next numbered file in `bot/migrations/` instead. Applied filenames are recorded in `bot.schema_migrations`, and a rejected migration stops the process and names the file.

| Table | Holds |
|---|---|
| `bot.clans` | CWL clan list: tag, name, who added it, when |
| `bot.clan_state` | Per clan per CWL month: monthly lock, one-time full alert, admin started/not-started mark |
| `bot.texts` | Saved text and base-link overrides from `!settext` / `!setlink` |
| `bot.settings` | Single-value settings such as the Master 1 Town Hall level |
| `bot.changes` | Admin audit trail (who, when, what kind, which target — never message bodies) |
| `bot.band_session` | One row: AES-256-GCM ciphertext of the BAND cookies + `localStorage` |
| `bot.schema_migrations` | Applied migration filenames |

`bot/db/site-user.sql` gives the Nations Website role exactly what it needs: `USAGE` on schema `bot`, `SELECT` on `settings` and `texts`, writes only on `texts`, and explicit revokes for everything else (including `band_session`) plus no `CREATE`. That boundary is verified by a negative authorization test in `bot/test/store.test.js`.

---

## HTTP endpoints (`/`, `/live`, `/health`)

`bot/src/health.js` serves plain-text HTTP endpoints on `PORT`. In Docker the port is only reachable inside the Compose/Dokploy network, never from the internet. Every response includes:

```text
Content-Type: text/plain; charset=utf-8
X-Content-Type-Options: nosniff
Cache-Control: no-store
X-Frame-Options: DENY
Content-Security-Policy: default-src 'none'
Referrer-Policy: no-referrer
```

| Method & Path | Status | Body | Notes |
|---|---|---|---|
| `GET /` or `GET /live` | `200` | `ok` | Liveness probe while the Node process is running |
| `HEAD /`, `HEAD /live`, `HEAD /health` | `200` or `503` | *(empty)* | Same headers and status codes as `GET` |
| `GET /health` | `200` or `503` | `status: ok\|problem`, `uptime: ...`, `last incoming: ...` | Detailed readiness/health check |
| Any method other than `GET` / `HEAD` | `405` | `Method Not Allowed` | Includes `Allow: GET, HEAD` header |
| Any other path | `404` | `Not Found` | — |

### Example `GET /health` responses

Healthy (`200 OK`):
```text
status: ok
uptime: 2h 14m 8s
last incoming: 2026-12-02 15:40:12 IST
```

Unhealthy (`503 Service Unavailable`):
```text
status: problem
uptime: 18m 5s
last incoming: never
```

### When `/health` switches to `503` (`status: problem`)

1. **Immediate (even in the first 10 minutes after boot):** Any channel has `loginRefused === true` or status `re-auth-needed` (for example, the saved browser session is no longer signed in).
2. **After a 10-minute startup grace period (`uptime >= 10 minutes`):**
   - Any configured channel has been out of `connected` state for `>= 10 minutes`.
   - Or the database is configured and has been failing for `>= 10 minutes`.

No HTTP endpoint ever prints chat IDs, BAND user numbers, tokens, cookies, or clan data.

---

## Healthchecks.io heartbeat

`bot/src/heartbeat.js` pings `HEARTBEAT_URL` every `10` minutes, but **only while `/health` reports `ok`**. A crashed, stopped, or logged-out bot therefore stops pinging and Healthchecks.io raises the alert (to Discord, on the owner's setup).

- Requests use a `10`-second timeout and `redirect: "error"`, so the private ping URL cannot be bounced to another host.
- The URL is treated as a secret: it is never logged, and the failure line is generic (`Heartbeat ping failed; Healthchecks.io will alert if this continues.`).
- When the check is skipped, the log says `Heartbeat skipped: BAND session or Postgres is not healthy.`

---

## Logging and secret redaction

`bot/src/logger.js` formats every line as:

```text
[2026-12-02T10:15:00.000Z] [INFO] HTTP server listening on port 3000
```

- `DEBUG` and `INFO` write to `stdout`; `WARN` and `ERROR` write to `stderr`.
- All `\r` and `\n` characters are replaced with spaces and remaining ASCII control characters are stripped, preventing log injection from chat messages or external responses.
- Every secret from `getSecretValues(config)` (`AUTH_TOKEN`, `COC_API_TOKEN`, `DATABASE_URL`, `WEIGHT_LIST_URL`, `SESSION_ENCRYPTION_KEY`, `HEARTBEAT_URL`) is redacted in raw, URL-encoded, and JSON-escaped forms as `[REDACTED]`, along with `Bearer ...`, `"sid":"..."`, and `"authTokenValue":"..."` patterns.
