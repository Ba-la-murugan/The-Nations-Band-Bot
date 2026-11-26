# Security Policy and Threat Model

## Scope

Nations BAND Bot is a Node.js chat bot connected to BAND chats over WebSocket (`ws`), serving a minimal plain-text HTTP health server (`/`, `/live`, `/health`), querying the Clash of Clans API through the RoyaleAPI proxy, storing non-PII configuration and CWL clan state in Cloudflare D1, and optionally reading a configured war-weight CSV/TSV sheet.

## Security Model and Trust Boundaries

- **Admin authorization (`ADMIN_USER_NOS`):** Every admin command declared in `bot/src/router.js` (`COMMAND_SPECS`) is checked strictly against numeric BAND `userNo` via `bot/src/permissions.js` before any handler runs. Display names, client-supplied roles, and chat text are never trusted for authorization.
- **No PII or chat history persistence:** Cloudflare D1 (`bot/src/store.js`) stores only clan tags/names, monthly CWL flags, editable response texts/links, settings, and admin user numbers in the `changes` audit log. Player names, player tags, war-weight sheets, and chat messages are never persisted.
- **Static parameterized SQL only:** All D1 statements use fixed SQL with positional `?` placeholders and explicit runtime type/format assertions.
- **Fixed external API endpoints and bounded responses:** CoC API calls go only to `https://cocproxy.royaleapi.dev/v1` and D1 calls go only to `https://api.cloudflare.com/client/v4`. User-supplied links in `!addclan` are never fetched (`?tag=` is extracted locally with `new URL`). Outbound requests enforce 10-second timeouts, 64 KB WebSocket frame bounds, and a 2 MB streaming limit on war-weight downloads with manual HTTPS-only redirect validation.
- **Secret isolation and redaction:** Secrets (`AUTH_TOKEN`, `COC_API_TOKEN`, `D1_ACCOUNT_ID`, `D1_DATABASE_ID`, `D1_API_TOKEN`, `WEIGHT_LIST_URL`) live only in environment variables or gitignored local `bot/.env`, are excluded from logs and error replies via `bot/src/logger.js`, and never appear on HTTP endpoints or in `bot/content/commands.json`.

## Rotating Compromised Credentials

If any credential is exposed or compromised:

1. **BAND `AUTH_TOKEN`:** Log out/rotate the BAND web session on the bot account, capture a new token locally with `node dev-secrets/fetch-secrets.js`, and update `AUTH_TOKEN` in Render.
2. **`COC_API_TOKEN`:** Revoke the compromised key in the Supercell Developer Portal and issue a new key restricted to the RoyaleAPI proxy IP (`45.79.218.79`).
3. **`D1_API_TOKEN`:** Revoke the token in Cloudflare Dashboard and generate a new scoped `D1:Edit` token for the bot's Cloudflare account.
4. **`WEIGHT_LIST_URL`:** Disable link sharing on the spreadsheet or duplicate to a new private sheet URL and update `WEIGHT_LIST_URL`.

## Reporting a Security Issue

Report suspected vulnerabilities or leaked credentials directly to the repository owner before opening a public issue.
