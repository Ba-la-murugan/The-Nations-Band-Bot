# Nations BAND Bot Documentation

Welcome to the Nations BAND Bot documentation. This guide explains what the bot does, how it works internally, how to run and configure it from scratch, and how to diagnose issues.

## Who this is for

- **Alliance members** using `!` or `;` commands in BAND chats to grab FWA base links, rules, and CWL info.
- **Alliance admins** checking bot status, managing permissions, and responding to health alerts.
- **Operators and developers** setting up the bot locally, running tests, configuring Render and cron monitors, or extending the code.

## What the bot does (and does not do)

| Does | Does not |
|---|---|
| Connects to configured BAND chats over WebSocket | Provide a public website or web admin panel |
| Answers public commands (`!ping`, `!help`, `!cwlclans`, `!links`, `!th15`, etc.) | Reply to non-command chatter, bare `!`, `;)` emoticons, or `! help` with a space |
| Tracks CWL clan open spots and states every 2 minutes with one-time full alerts | Open/close clans, start CWL, or accept untagged arbitrary URLs |
| Gates admin commands (`!admin`, `!status`, `!addclan`, `!cwlth`, `!settext`, `!setlink`, `!checkweight`) by BAND user number | Trust display names or client-supplied roles for admin access |
| Serves plain-text `/live`, `/`, and `/health` HTTP endpoints | Expose tokens, chat IDs, user numbers, or clan data on HTTP endpoints |
| Redacts configured secrets and strips newlines from logs | Store message history, member names, member tags, or war weight lists |

## Why it is built this way

- **Direct WebSocket client instead of a headless browser in production:** Running Chrome/Puppeteer 24/7 does not fit a free-tier web service. A lightweight Node.js WebSocket client with `ws` uses minimal memory and stays stable on small hosts.
- **Central command table (`bot/src/router.js`):** All command names, aliases, and `public` vs `admin` access levels live in one table so `!help`, `!admin`, and authorization checks never drift out of sync.
- **Content separated from code (`bot/content/commands.json`):** Draft alliance texts, FWA base layout links, reply templates, and league spot limits live in JSON rather than hardcoded in JavaScript.
- **Strict startup validation (`bot/src/config.js`):** Missing or malformed settings fail fast at boot with one clear message instead of failing silently in chat later.
- **Built-in Node test runner (`node --test`):** Zero test framework dependencies keep the dependency tree minimal (`ws` and `dotenv` only).

## How the pieces connect

```mermaid
flowchart LR
    Member["BAND Chat Members & Admins"] <-->|"WebSocket (wss://)"| WS["bot/src/ws/connection.js\n& protocol.js"]
    WS --> Router["bot/src/router.js\n& permissions.js"]
    Router --> Texts["bot/src/texts.js\n& commands.json"]
    Router --> CWL["bot/src/cwl/clans.js\n& watcher.js"]
    Router --> Weight["bot/src/weight.js\n(!checkweight)"]
    Router --> Health["bot/src/health.js\n(!status, /live, /health)"]
    CWL --> Clash["RoyaleAPI CoC Proxy\n(bot/src/clash.js)"]
    CWL --> Store["Cloudflare D1 REST\n(bot/src/store.js)"]
    Texts --> Store
    Weight --> Sheets["Google Sheets CSV/TSV\n(WEIGHT_LIST_URL)"]
    Cron["Cron Service\n(/live every 10m, /health every 30m)"] -->|"HTTP GET / HEAD"| Health
    Operator["Operator PC\n(dev-secrets/fetch-secrets.js)"] -->|"Writes AUTH_TOKEN & BOT_USER_NO"| Env["bot/.env / Render Env"]
```

## Documentation pages

| Page | Covers |
|---|---|
| [Commands](commands.md) | Command syntax, ignored inputs, cooldowns, every public and admin command, and exact reply examples |
| [Configuration & HTTP endpoints](configuration.md) | Every environment variable, validation rules, `commands.json` schema, and `/live` + `/health` behavior |
| [Setup & deployment](setup-and-deployment.md) | Clean PC setup, capturing `AUTH_TOKEN` safely, Cloudflare D1 account prep, Render hosting, and cron alerts |
| [Testing & CI](testing.md) | Automated `node --test` suite, mocked boundaries, GitHub Actions CI, and live chat verification |
| [Troubleshooting](troubleshooting.md) | Every startup error, WebSocket/login error, rate-limit log, and token-script error with causes and fixes |
| [Security policy](../SECURITY.md) | Threat model, trust boundaries, security invariants, and key rotation steps |
