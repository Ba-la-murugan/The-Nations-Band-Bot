# Setup and Deployment

Follow these steps to run the bot on a clean PC, capture the BAND login token safely, prepare hosting on Render, and set up uptime monitoring.

---

## 1. Clean PC setup

### Prerequisites

- **Git**
- **Node.js `24.22.1`** (the exact version pinned in `bot/.node-version`)

Verify Node and npm versions:

```powershell
node -v
# Expected: v24.22.1

npm -v
```

### Install dependencies and verify tests

```powershell
git clone <your-private-repo-url>
cd "band bot\bot"
npm ci
npm test
```

Expected output at the end of `npm test`:

```text
ℹ tests 70
ℹ suites 0
ℹ pass 70
ℹ fail 0
```

### Create `bot/.env`

Copy the placeholder file and fill in your values (never commit `bot/.env` — it is ignored by `.gitignore`):

```powershell
Copy-Item .env.example .env
```

---

## 2. Capturing `AUTH_TOKEN`, `BOT_USER_NO`, `WS_URL`, and chat IDs

Because BAND's web chat authenticates via browser session cookies and a WebSocket `cmd 100` handshake, use the local helper script `dev-secrets/fetch-secrets.js` (kept local-only and outside `bot/`).

### One-time setup in `dev-secrets/`

1. Install `puppeteer-core` inside `dev-secrets/` (keep it separate from `bot/package.json`):
   ```powershell
   npm --prefix dev-secrets install puppeteer-core@25.17.0
   ```
2. Copy `dev-secrets/config.example.json` to `dev-secrets/config.json`.
3. Open `brave://version` in Brave (logged into the **dedicated bot BAND account**, not your personal account) and copy:
   - `bravePath` (Executable Path, e.g. `C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe`)
   - `userDataDir` (Profile Path's parent `User Data` folder)
   - `profile` (the profile folder name, e.g. `Default` or `Profile 1`)
4. **Close all Brave windows** so the profile is not locked.

### Run the token script

```powershell
node dev-secrets/fetch-secrets.js
```

When Brave opens BAND:
- Click into one of the target chats if a chat window does not open automatically.
- The script intercepts the outgoing `cmd 100` WebSocket handshake in memory, writes `AUTH_TOKEN` and `BOT_USER_NO` directly into `bot/.env` (leaving your other `.env` keys intact), and prints:
  - the detected `wss://...` endpoint (with query parameters stripped) for `WS_URL`
  - any visible `C-...` channel IDs for `CHANNEL_IDS`
  - `token saved` (never printing the token itself)

### Start the bot locally

```powershell
cd bot
npm start
```

Expected startup logs (example with made-up channel ID):

```text
[2026-12-02T10:15:00.000Z] [INFO] HTTP server listening on port 3000
[2026-12-02T10:15:00.100Z] [INFO] Starting 1 channel connections...
[2026-12-02T10:15:00.400Z] [INFO] Sent auth handshake for channel C-ExampleChat01, waiting for session...
[2026-12-02T10:15:00.700Z] [INFO] Channel C-ExampleChat01 connected
```

Press `Ctrl+C` to stop cleanly.

---

## 3. Hosting on Render (Free Web Service)

1. Create a **dedicated Render workspace** for this bot alone so its 750 free monthly instance hours are not shared with other services.
2. Connect the private GitHub repository and create a new **Web Service** with:
   - **Root Directory:** `bot`
   - **Build Command:** `npm ci`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/live`
   - **Environment Variables:**
     - `NODE_VERSION` = `24.22.1` (matches `bot/.node-version`)
     - `AUTH_TOKEN`, `BOT_USER_NO`, `CHANNEL_IDS`, `ADMIN_USER_NOS`, `WS_URL`, `LOG_LEVEL=INFO` (and `ALERT_CHANNEL_ID` if used)
     - Do **not** hardcode `PORT`; Render injects `PORT` automatically.
3. Deploy and verify `https://<your-render-service>.onrender.com/live` returns `ok` (`200`) and `/health` returns `status: ok` (`200`).

---

## 4. Cron keep-awake and failure alerts

Render's free web service spins down after 15 minutes of inactivity. Set up two jobs in a free external cron service (for example cron-job.org):

| Job | Target URL | Method | Interval | Alert rule |
|---|---|---|---|---|
| Keep-awake | `https://<your-service>.onrender.com/live` | `GET` or `HEAD` | Every `10 minutes` | Optional |
| Health alert | `https://<your-service>.onrender.com/health` | `GET` | Every `30 minutes` | Email on non-`200` (triggers when `/health` returns `503`) |

---

## 5. Preparing Clash of Clans API & Cloudflare D1 (Phase 2+)

When preparing credentials for upcoming CWL tracking and persistence features:

- **Clash of Clans API token:** Create a key on the Clash of Clans developer portal allowlisted to the RoyaleAPI proxy IP (`45.79.218.79`) and store it in `COC_API_TOKEN`. The bot calls `https://cocproxy.royaleapi.dev/v1` directly.
- **Cloudflare D1 database:** Because Cloudflare `D1:Edit` API tokens apply at the **account level** rather than per database UUID, create a **dedicated Cloudflare account** separate from any website databases, create one D1 database on the Workers Free plan, and store `D1_ACCOUNT_ID`, `D1_DATABASE_ID`, and `D1_API_TOKEN` in `bot/.env` and Render's secret environment settings.
- **War weight list (`WEIGHT_LIST_URL`, optional):** Convert the `.xlsx` sheet into a Google Sheet and set `WEIGHT_LIST_URL` (kept secret in `bot/.env` and Render) to its CSV or TSV export URL (for example `https://docs.google.com/spreadsheets/d/<sheet-id>/export?format=csv` or a published-to-web `output=csv` link). Leave it blank until the sheet contains `#`-prefixed player tags.
