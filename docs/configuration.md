# Configuration, Content, and HTTP Endpoints

At startup, `bot/src/config.js` loads `bot/.env` (if present) via `dotenv` (`quiet: true`), validates every environment setting, validates `bot/content/commands.json`, registers all secret values with the logger for redaction, and freezes the resulting config object.

If **any** startup check fails, the process prints one sanitized `[ERROR] Startup failed: ...` line and exits with code `1`.

---

## Environment variables

See `bot/.env.example` for a safe placeholder template.

| Variable | Required? | Format & validation rules | Default | Secret? |
|---|---|---|---|---|
| `AUTH_TOKEN` | Yes | Non-empty string, no control characters (`\u0000–\u001f`, `\u007f`) | — | Yes |
| `BOT_USER_NO` | Yes | Positive safe integer (`^\d+$`, `> 0`) | — | No |
| `CHANNEL_IDS` | Yes | Comma-separated list of `C-<alphanumeric>` IDs; duplicates are deduplicated | — | No |
| `ADMIN_USER_NOS` | No | Comma-separated positive safe integers; empty means no admins | `[]` (no admins) | No |
| `ALERT_CHANNEL_ID` | No | Empty, or one `C-<alphanumeric>` ID that **must also appear in `CHANNEL_IDS`** | `""` | No |
| `WS_URL` | No (needed for live chat) | Empty, or a valid `wss://` URL with no spaces or control characters. When empty, the HTTP server runs and WebSocket connections are skipped with a warning | `""` | No |
| `PORT` | No | Integer from `1` to `65535` (Render sets this automatically) | `3000` | No |
| `LOG_LEVEL` | No | Case-insensitive: `DEBUG`, `INFO`, `WARN`, or `ERROR` | `INFO` | No |
| `COC_API_TOKEN` | From Phase 2 | Non-empty string with no control characters when Phase 2 is enabled | `""` | Yes |
| `D1_ACCOUNT_ID` | From Phase 2 | `8–128` characters matching `[A-Za-z0-9_-]` when Phase 2 is enabled | `""` | Private |
| `D1_DATABASE_ID` | From Phase 2 | `8–128` characters matching `[A-Za-z0-9_-]` when Phase 2 is enabled | `""` | Private |
| `D1_API_TOKEN` | From Phase 2 | Non-empty string with no control characters when Phase 2 is enabled | `""` | Yes |
| `WEIGHT_LIST_URL` | No | Empty, or a public `https://` URL (no embedded credentials, localhost/local hostnames, or loopback/private/link-local/metadata IP addresses) with no spaces or control characters | `""` | Yes |

### Fixed constants in code (`FIXED`)

These values are intentionally not configurable via environment variables:

| Constant | Value | Purpose |
|---|---|---|
| `COC_API_BASE_URL` | `https://cocproxy.royaleapi.dev/v1` | RoyaleAPI Clash of Clans proxy base URL |
| `D1_API_BASE_URL` | `https://api.cloudflare.com/client/v4` | Cloudflare REST API base URL |
| `HEARTBEAT_INTERVAL` | `30000` ms | BAND WebSocket keepalive frame interval |
| `RECONNECT_BASE_DELAY` | `2000` ms | Initial WebSocket reconnect backoff |
| `RECONNECT_MAX_DELAY` | `60000` ms | Maximum WebSocket reconnect backoff (+ `0–999` ms jitter) |
| `COOLDOWN_MS` | `5000` ms | Per-user per-command cooldown |
| `MAX_SENDS_PER_MIN` | `10` | Per-channel rolling 60s send limit |
| `MIN_SEND_INTERVAL` | `1500` ms | Minimum delay between outgoing chat frames |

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

## HTTP endpoints (`/`, `/live`, `/health`)

`bot/src/health.js` serves plain-text HTTP endpoints on `PORT`. Every response includes:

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

1. **Immediate (even in the first 10 minutes after boot):** Any channel has `loginRefused === true` or status `re-auth-needed` (for example, BAND returned an auth reply without a `sid` or failed 3 fast handshakes in a row).
2. **After a 10-minute startup grace period (`uptime >= 10 minutes`):**
   - Any configured channel has been out of `connected` state for `>= 10 minutes`.
   - Or the database is configured and has been failing for `>= 10 minutes`.

No HTTP endpoint ever prints chat IDs, BAND user numbers, tokens, or clan data.

---

## Logging and secret redaction

`bot/src/logger.js` formats every line as:

```text
[2026-12-02T10:15:00.000Z] [INFO] HTTP server listening on port 3000
```

- `DEBUG` and `INFO` write to `stdout`; `WARN` and `ERROR` write to `stderr`.
- All `\r` and `\n` characters are replaced with spaces and remaining ASCII control characters are stripped, preventing log injection from chat messages or external responses.
- Every secret from `getSecretValues(config)` (`AUTH_TOKEN`, `COC_API_TOKEN`, `D1_ACCOUNT_ID`, `D1_DATABASE_ID`, `D1_API_TOKEN`, `WEIGHT_LIST_URL`) is redacted in raw, URL-encoded, and JSON-escaped forms as `[REDACTED]`, along with `Bearer ...`, `"sid":"..."`, and `"authTokenValue":"..."` patterns.
