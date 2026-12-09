# Nations BAND Bot Documentation

Welcome to the Nations BAND Bot documentation. This guide explains what the bot does, how it works internally, how to run and configure it from scratch, and how to diagnose issues.

## Who this is for

- **Alliance members** using `!` or `;` commands in BAND chats to grab FWA base links, rules, and CWL info.
- **Alliance admins** checking bot status, managing permissions, and responding to health alerts.
- **Operators and developers** running the bot on a PC with Docker, deploying it to the VPS with Dokploy, or extending the code.

## What the bot does (and does not do)

| Does | Does not |
|---|---|
| Connects to configured BAND chats through a shared headless browser, with a WebSocket-only fallback | Provide a public website, admin panel, or public bot URL |
| Answers public commands (`!ping`, `!help`, `!cwlclans`, `!links`, `!th15`, etc.) | Reply to non-command chatter, bare `!`, `;)` emoticons, or `! help` with a space |
| Tracks CWL clan open spots and states every 2 minutes with one-time full alerts | Open/close clans, start CWL, or accept untagged arbitrary URLs |
| Gates admin commands (`!admin`, `!status`, `!addclan`, `!removeclan`, `!cwlth`, `!newcmd`, `!editcmd`, `!setadmin`, `!checkweight`) by BAND user number | Trust display names or client-supplied roles for admin access |
| Serves plain-text `/live` and `/health` endpoints on an internal port only | Expose tokens, chat IDs, user numbers, cookies, or clan data on HTTP endpoints |
| Stores clans, states, texts, and the encrypted browser session in Postgres | Store chat transcripts, member names, member tags, or war weight lists |
| Pings Healthchecks.io while BAND and Postgres look healthy | Run its own alerting system (Healthchecks.io notifies Discord) |

## Why it is built this way

- **One headless browser for every chat (`bot/src/transport/puppeteer.js`):** a single isolated `BrowserContext` listens to all configured chats through the Chrome DevTools Protocol, so the bot can later post images as well as text while sharing one `chrome-headless-shell` container with other bots.
- **The WebSocket client stays as a fallback (`BAND_TRANSPORT=ws`):** if the browser transport has a live problem, the reviewed `ws` client can carry text-only replies without changing any other code.
- **Postgres, not a hosted key-value database:** the bot and the Nations Website share one `nations` database, with the bot in schema `bot` and a least-privilege role for the website (`bot/db/site-user.sql`).
- **The BAND session lives encrypted in Postgres (`bot.band_session`):** cookies and `localStorage` are AES-256-GCM ciphertext, so no session file is written to container disk.
- **Central command table (`bot/src/router.js`):** command names, aliases, and `public` vs `admin` access levels live in one table so `!help`, `!admin`, and authorization checks never drift apart.
- **Content separated from code (`bot/content/commands.json`):** alliance texts, FWA base links, reply templates, and league spot limits live in JSON rather than hardcoded in JavaScript.
- **Strict startup validation (`bot/src/config.js`):** missing or malformed settings fail fast at boot with one clear message instead of failing silently in chat later.
- **Built-in Node test runner (`node --test`):** zero test framework dependencies keep the dependency tree small (`pg`, `puppeteer-core`, `ws`, `dotenv`).

## How the pieces connect

```mermaid
flowchart LR
    Member["BAND Chat Members & Admins"] --> Band["band.us (web chat)"]
    Band <-->|"CDP network frames"| Chromium["chrome-headless-shell\n(shared container)"]
    Chromium <-->|"puppeteer-core"| Pup["bot/src/transport/puppeteer.js\n(one isolated BrowserContext)"]
    Pup --> Router["bot/src/router.js\n& permissions.js"]
    WS["bot/src/ws/connection.js\n(BAND_TRANSPORT=ws fallback)"] --> Router
    Router --> Texts["bot/src/texts.js\n& commands.json"]
    Router --> CWL["bot/src/cwl/clans.js\n& watcher.js"]
    Router --> Weight["bot/src/weight.js\n(!checkweight)"]
    Router --> Health["bot/src/health.js\n(!status, /live, /health)"]
    CWL --> Clash["RoyaleAPI CoC Proxy\n(bot/src/clash.js)"]
    CWL --> Store["Postgres (bot schema)\n(bot/src/store.js)"]
    Texts --> Store
    Store --> Session["bot.band_session\n(encrypted cookies)"]
    Weight --> Sheets["Google Sheets CSV/TSV\n(WEIGHT_LIST_URL)"]
    Health --> HC["Healthchecks.io\n(one ping every 10 min)"]
    Operator["Owner PC\n(just db-setup / just up)"] --> Docker["Docker Compose\nbot + browser + db"]
    GH["GitHub Actions\n(tests, GHCR image)"] --> Dokploy["Dokploy on the VPS"]
```

## Documentation pages

| Page | Covers |
|---|---|
| [Commands](commands.md) | Command syntax, ignored inputs, cooldowns, every public and admin command, and exact reply examples |
| [Configuration & HTTP endpoints](configuration.md) | Every environment variable, validation rules, `commands.json` schema, database tables and grants, and `/live` + `/health` behavior |
| [Setup & deployment](setup-and-deployment.md) | Local Docker stack, capturing the BAND session, the shared browser container, GHCR and Dokploy releases, and Healthchecks.io alerts |
| [Testing, CI & Git hooks](testing.md) | The `node --test` suite, the isolated Postgres test database, GitHub Actions CI/CD, and `.githooks/pre-commit` |
| [Troubleshooting](troubleshooting.md) | Startup, database, migration, browser transport, session, heartbeat, and game-data errors with causes and fixes |
| [Security policy](../SECURITY.md) | Threat model, trust boundaries, security invariants, and key rotation steps |
