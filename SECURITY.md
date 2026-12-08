# Security Policy and Posture

## Scope

Nations BAND Bot is a Node.js chat bot for The Nations alliance. It connects to configured BAND chats through a shared headless Chromium container (`puppeteer-core` against `chromedp/headless-shell`, with `BAND_TRANSPORT=ws` kept as a text-only fallback), exposes only an internal plain-text HTTP health server (`/`, `/live`, `/health`), queries the Clash of Clans API through the fixed RoyaleAPI proxy, stores alliance configuration, CWL clan state, and encrypted BAND session cookies in PostgreSQL (`nations` database, schema `bot`), optionally downloads a configured war-weight CSV/TSV sheet, and sends uptime pings to Healthchecks.io.

---

## Enforced Structurally

- **Admin authorization (`ADMIN_USER_NOS`):** Every admin command in `bot/src/router.js` (`COMMAND_SPECS`) is checked strictly against numeric BAND `userNo` via `bot/src/permissions.js` before any handler runs. Display names, client-supplied roles, and chat text are never trusted. Non-admin negative-authz tests cover every admin command.
- **Database boundary and least-privilege Postgres role:**
  - Static check (`npm run lint:security`) forbids importing `pg` outside `bot/src/store.js`, forbids unparameterized single-line or multi-line SQL interpolation, and forbids `GRANT` statements in `bot/migrations/`.
  - All SQL uses static parameterized `$1`, `$2` queries. Player names, player tags, war-weight sheets, and chat transcripts are never persisted.
  - External website grants live only in `bot/db/site-user.sql` and are verified by negative-authz tests against `postgres:17` (`bot/test/store.test.js`, `bot/test/session-authz.test.js`) proving `nations_site` cannot read or write `bot.band_session`, `bot.clans`, `bot.clan_state`, `bot.changes`, or `bot.schema_migrations`.
- **Browser transport isolation:**
  - Static check forbids importing `puppeteer-core` outside `bot/src/transport/puppeteer.js` and forbids Chromium `--single-process`.
  - Uses a dedicated isolated `BrowserContext` (`createBrowserContext()`), allows only `https://*.band.us`, `wss://*.band.us`, and `https://ssl.pstatic.net` (BAND's static JS/CSS CDN), blocks trackers, fonts, media, and incoming chat images, and exits (`exit(1)`) if the shared browser disconnects so Dokploy restarts cleanly.
- **Encrypted BAND session storage:** Cookies and `localStorage` are filtered strictly to `band.us` / `*.band.us` (`normalizeSession`) and encrypted with AES-256-GCM using a `scrypt`-derived key from `SESSION_ENCRYPTION_KEY` before saving in `bot.band_session`. No session file is written to container disk.
- **Outbound request & SSRF controls:**
  - Static check allows `fetch` only in `clash.js`, `weight.js`, and `heartbeat.js`, and forbids `redirect: "follow"`.
  - `clash.js` calls only `https://cocproxy.royaleapi.dev/v1` with `redirect: "error"` and a 10-second timeout.
  - `heartbeat.js` calls only the validated public HTTPS `HEARTBEAT_URL` with `redirect: "error"` and never logs the URL.
  - `weight.js` enforces public HTTPS URLs, verifies DNS-resolved IP addresses are public before every fetch hop (blocking loopback, link-local, metadata, and private Docker/LAN ranges), validates every manual redirect (max 5 hops), and caps downloads at 2 MB and 10 seconds.
  - `!addclan` never opens or fetches user-supplied URLs — it parses only `?tag=` locally with `new URL`.
- **Output & amplification safety:** Unknown command replies truncate echoed input to 32 characters and strip control characters; all HTTP responses set `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`; `/live` and `/health` never expose chat IDs, user numbers, cookies, clan data, or secrets.
- **Secret isolation & log redaction:** `process.env` is read only in `bot/src/config.js` (enforced by static lint). `bot/src/logger.js` strips newlines/control characters to prevent log forging and redacts configured secrets, DB passwords, URL-encoded/JSON-escaped variants, `Bearer` tokens, `sid`/`authTokenValue` fields, Postgres URL credentials, and `Cookie`/`Set-Cookie` headers.
- **CI gates (`.github/workflows/ci.yml`):** Pinned Node.js (`bot/.node-version`), SHA-pinned GitHub Actions, `npm ci --ignore-scripts`, `npm run lint:security`, `npm audit --audit-level=high`, and full `npm test` against `postgres:17`.

---

## Enforced by Review

- Business logic and concurrency (CWL monthly lock ordering, full-clan alert deduplication, `!addclan`/`!removeclan` serialization lock).
- Cryptographic session code (`bot/src/transport/session.js`) and browser navigation/origin checks (`bot/src/transport/puppeteer.js`).

---

## Known Gaps (Honest Checklist)

- [ ] **Multi-chat single-tab live verification:** Confirmed live incoming frames on 1 chat (`C-xgRF`); wildcard `CHANNEL_IDS=*` discovery and `/health` 0-chat outage alerting are now unit-tested, and multi-chat live verification is ready once the BAND session is refreshed.
- [ ] **Production VPS / Dokploy & backups:** VPS deployment, Dokploy health/rollback checks, Healthchecks.io Discord alerts, and encrypted Google Drive Postgres backup + restore drill are owner-side tasks still pending.
- [ ] **DNS rebinding TOCTOU window in `weight.js`:** `weight.js` validates DNS-resolved IPs immediately before each `fetch` hop, but Node's built-in `fetch` resolves DNS again on connect (low practical risk because `WEIGHT_LIST_URL` is owner-configured, not user-supplied).
- [ ] **Local pre-commit secret scanner:** No local `gitleaks` pre-commit hook is installed automatically; `.gitignore` keeps `.env` and `dev-secrets/` untracked, and GitHub Secret Scanning protects the remote repo.

---

## Rotating Compromised Credentials

1. **BAND session / `AUTH_TOKEN`:** Sign out the bot account on BAND, sign back in, re-capture & import locally with `just login` (or `node dev-secrets/fetch-secrets.js` + `just push-session <host> <container>` for the VPS), and update `AUTH_TOKEN` if using `ws` fallback.
2. **`SESSION_ENCRYPTION_KEY`:** Generate a new 32-byte random hex key, update `SESSION_ENCRYPTION_KEY` in Dokploy / `bot/.env`, and re-import `dev-secrets/band-session.json` with `save-session.js`.
3. **`DATABASE_URL`:** Rotate the `nations_bot` Postgres password on the VPS and update `DATABASE_URL` in Dokploy.
4. **`COC_API_TOKEN`:** Revoke the key in the Supercell Developer Portal and issue a new key scoped to the RoyaleAPI proxy IP (`45.79.218.79`).
5. **`WEIGHT_LIST_URL`:** Turn off link sharing or duplicate the spreadsheet to a new private URL and update `WEIGHT_LIST_URL`.
6. **`HEARTBEAT_URL`:** Reset the check's ping key in Healthchecks.io and update `HEARTBEAT_URL`.

## Reporting a Security Issue

Report suspected vulnerabilities or leaked credentials directly to the repository owner before opening a public issue.
