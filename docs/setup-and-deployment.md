# Setup and Deployment

The bot runs two ways: a local Docker stack on your PC for development and live checks, and a container image on the VPS deployed by Dokploy. Both use the same image and the same environment settings.

---

## 1. Prerequisites

| Tool | Why |
|---|---|
| **Docker Desktop** | Runs `db` (postgres:17), `browser` (chrome-headless-shell), and `bot` |
| **just** (optional) | Short recipes for the local stack (`justfile`) |
| **Node.js `24.22.1`** | Only needed to run tests or scripts outside Docker |

---

## 2. Local stack on your PC

The `compose.yaml` at the repository root defines three services:

| Service | Image / build | Notes |
|---|---|---|
| `db` | `postgres:17` | Published on `127.0.0.1:5432` only (never the network) |
| `browser` | `chromedp/headless-shell:159.0.8154.34` | `--init`, `shm_size: 256mb`, `mem_limit: 1024m`, **no published ports** |
| `bot` | `bot/Dockerfile` | `PORT=8080`, no published ports, waits for a healthy database |

Create `bot/.env` first (the bot service reads it with `env_file`):

```powershell
Copy-Item bot\.env.example bot\.env
```

Fill in at least:

```text
BAND_TRANSPORT=puppeteer
BOT_USER_NO=<the bot account's numeric BAND user number>
CHANNEL_IDS=C-<chat one>,C-<chat two>
BROWSER_URL=http://browser:9222
SESSION_ENCRYPTION_KEY=<a long random string, 16+ chars>
DATABASE_URL=postgres://nations_bot:local-dev-only@db:5432/nations
```

Then use the recipes:

```powershell
just db-setup   # create schema bot, the local website role, migrations, and grants
just up         # start the whole stack in the background (builds only a missing image)
just dev        # run the bot with the database and browser, with attached logs
just build      # build the images on purpose
just rebuild    # rebuild the images and restart the stack on them
just logs       # follow the container logs
just down       # stop the local stack, keeping images and the database volume
```

Without `just`, the same steps are `docker compose --project-name nations-band-bot up -d --wait db`, the SQL in the `db-setup` recipe, then `docker compose --project-name nations-band-bot up -d` (or `... up bot` for attached logs). The fixed project name keeps every container, network and the database volume under `nations-band-bot`, and plain startup never rebuilds an image that already exists.

Expected startup logs (example with made-up chat IDs):

```text
[2026-12-07T09:00:00.000Z] [INFO] HTTP server listening on port 8080
[2026-12-07T09:00:00.050Z] [INFO] Connecting to the shared Chromium container...
[2026-12-07T09:00:02.100Z] [INFO] Saved BAND session restored.
[2026-12-07T09:00:03.400Z] [INFO] BAND browser transport ready for 2 chat(s).
[2026-12-07T09:00:03.500Z] [INFO] Database ready (0 saved text/link override(s) loaded).
```

Press `Ctrl+C` (or `just down`) to stop.

---

## 3. Capturing the BAND session

In `puppeteer` mode the bot signs in with the bot account's BAND cookies and `localStorage`. They are captured once, encrypted, and stored in `bot.band_session`; the browser transport re-saves them every 15 minutes.

### Capture it (one time, on your PC)

The local helper `dev-secrets/fetch-secrets.js` opens Brave with the bot account's profile, waits for the BAND login handshake, saves `AUTH_TOKEN` and `BOT_USER_NO` into `bot/.env`, and writes the `*.band.us` cookies plus `localStorage` to `dev-secrets/band-session.json`. It never prints a cookie or token.

```powershell
Copy-Item dev-secrets\config.example.json dev-secrets\config.json
# Fill in bravePath / userDataDir / profile from brave://version, then close all Brave windows.
node dev-secrets\fetch-secrets.js
```

The helper reuses the `puppeteer-core` copy inside `bot/node_modules`. If that is missing, run `npm --prefix dev-secrets install puppeteer-core@25.17.0` once.

The script prints the number of cookies and storage items it saved, and the import command to run next.

### Import it into Postgres

```powershell
$env:SESSION_ENCRYPTION_KEY = "<the same key as bot/.env>"
$env:DATABASE_URL = "postgres://nations_bot:...@127.0.0.1:5432/nations"
node bot\scripts\save-session.js dev-secrets\band-session.json
```

The file is ordinary JSON, so you can also build it by hand. It must look like this (values are yours; cookie values are never printed):

```json
{
  "cookies": [
    { "name": "cookie-name", "value": "cookie-value", "domain": ".band.us", "path": "/", "secure": true }
  ],
  "origins": [
    {
      "origin": "https://www.band.us",
      "localStorage": [{ "name": "storage-key", "value": "storage-value" }]
    }
  ]
}
```

Only `band.us` / `*.band.us` cookies and origins survive validation; anything else is dropped. The file must be under `512 KB` and stays git-ignored inside `dev-secrets/`.

### What the browser transport does with it

- Restores the cookies and `localStorage` into a **new isolated `BrowserContext`** (never the shared default context).
- Discovers each configured chat's Band ID from BAND's own API responses, opens one chat tab (`/band/<bandId>/chat/<channelId>`), and listens through the CDP `Network.webSocketFrameReceived` event.
- Allows only `https://*.band.us`, `wss://*.band.us`, and `https://ssl.pstatic.net` (BAND's static JS/CSS CDN), and blocks trackers, fonts, media, and incoming chat images.
- Reloads the chat tab every 6 hours and re-saves the session every 15 minutes.
- Exits the process (`exit(1)`) when the shared Chromium container disconnects, so Dokploy restarts the bot.

If the session is signed out, the log says `BAND session is not signed in - capture fresh cookies with dev-secrets.` and `/health` returns `503`.

---

## 4. Releasing to the VPS (GHCR → Dokploy)

`.github/workflows/ci.yml` runs on every push and pull request:

1. **`test`** — `postgres:17` service, `npm ci --ignore-scripts`, `npm run lint:security`, `npm audit --audit-level=high`, `npm test`.
2. **`image`** — only on a push to `master`: builds `bot/Dockerfile` and pushes `ghcr.io/<owner>/<repo>:<sha>` and `:latest`.
3. **`deploy`** — only on a push to `master`: POSTs the Dokploy deploy webhook, which pulls the new image.

Repository setup (owner):

- Add the repository secret `DOKPLOY_DEPLOY_WEBHOOK` (from the Dokploy application's deploy webhook). The deploy job **fails loudly** when it is missing.
- GHCR authentication uses the built-in `GITHUB_TOKEN`; no extra secret is needed.

Dokploy application settings (owner):

- Image source: the GHCR image above.
- Environment: `BAND_TRANSPORT`, `BOT_USER_NO`, `CHANNEL_IDS`, `ADMIN_USER_NOS`, `ALERT_CHANNEL_ID`, `BROWSER_URL`, `SESSION_ENCRYPTION_KEY`, `DATABASE_URL`, `COC_API_TOKEN`, `WEIGHT_LIST_URL`, `HEARTBEAT_URL`, `LOG_LEVEL`.
- Health check path: `/live` (the container listens on `8080` internally).
- Rollback enabled on a failed health check; no public domain is mapped to the bot.
- The shared `chrome-headless-shell` container runs next to the bot (same internal network, `BROWSER_URL=http://<container>:9222`, no published ports).

---

## 5. Healthchecks.io alerts

1. Create one check in Healthchecks.io and set its period to `15` minutes (the bot pings every `10` minutes; any period from `5` to `15` minutes works).
2. Copy the check's ping URL into `HEARTBEAT_URL`.
3. Connect the integration to Discord, and let Dokploy also send its own deploy/rollback notices to Discord.

The bot pings only while `/health` is `ok`, so an expired BAND session or a dead database stops the pings and raises the alert.

---

## 6. Game data and the war weight list

- **Clash of Clans API token:** create a key on the Clash of Clans developer portal, allowlisted to the RoyaleAPI proxy IP (`45.79.218.79`), and store it in `COC_API_TOKEN`. The bot calls `https://cocproxy.royaleapi.dev/v1` directly.
- **War weight list (`WEIGHT_LIST_URL`, optional):** publish the sheet as CSV/TSV (for example `https://docs.google.com/spreadsheets/d/<sheet-id>/export?format=csv`) and keep the URL secret. The list must contain `#`-prefixed player tags; nothing from it is cached or logged.

---

## 7. Backups

The VPS keeps the database on a Docker volume, so a nightly encrypted `pg_dump` uploaded to Google Drive with `rclone` (owner-run cron) is the recovery path. Test a restore into a scratch database before the first real release, and repeat the drill after schema changes.

---

## 8. Live verification checklist (private test chat)

1. **Public commands:** send `!ping`, `!help`, `;help`, `!cwl`, `!clans`, `!guide`, `!bonus`, `!fwa`, `!links`, `!base`, `!th15`, `!th 15`, and `!th99`, plus non-commands (`;)`, `! help`) to confirm non-commands get no reply.
2. **Admin gate:** send `!admin` and `!status` from an admin account and check the replies; send them from a non-admin account and confirm `"Unavailable command. Use !help for list of commands."`.
3. **Internal endpoints:** from the VPS host, `curl` the container's `/live` (`200 ok`) and `/health` (`200 status: ok`).
4. **Failure drill (once):** stop the database container and confirm `/health` turns `503`, the heartbeat stops pinging, and Discord receives the Healthchecks.io alert; then start it again.
