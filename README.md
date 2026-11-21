# Nations BAND Bot

A Node.js chat bot for The Nations' BAND chats that replies to `!` and `;` commands with FWA base links, alliance guides, and CWL clan information.

## What it does

- Connects directly to one or more BAND group chats over WebSocket using the bot account's session token.
- Recognizes commands starting with `!` or `;` (for example `!help`, `;ping`, `!th15`, `!links`) and enforces per-user cooldowns and per-channel send limits.
- Enforces admin access strictly by numeric BAND user ID (`ADMIN_USER_NOS`) before running privileged commands such as `!admin` and `!status`.
- Exposes plain-text HTTP endpoints (`/`, `/live`, and `/health`) for hosting checks and uptime monitoring.
- Redacts configured secrets and strips control characters/newlines from all log lines.

## What it does not do

- It is not a web dashboard or website; all user interaction happens inside BAND chats.
- It does not store chat transcripts, member names, or member tags.
- It does not auto-install or auto-update dependencies at runtime; exact package versions are pinned in `bot/package-lock.json`.

## Repository layout

- `bot/` — The Node.js application:
  - `src/` — Source modules (`index.js`, `config.js`, `store.js`, `clash.js`, `cwl/clans.js`, `cwl/rules.js`, `cwl/watcher.js`, `router.js`, `permissions.js`, `texts.js`, `health.js`, `logger.js`, `ws/connection.js`, `ws/protocol.js`)
  - `content/commands.json` — Default public command texts, FWA base links, reply templates, and league spot capacities
  - `test/` — Automated test suite using Node's built-in test runner (`node --test`)
  - `.env.example` — Placeholder environment template (copy to `bot/.env` locally; never commit `.env`)
  - `.node-version` — Pinned Node.js version (`24.22.1`)
- `docs/` — Full documentation for running, configuring, using, testing, and troubleshooting the bot
- `.github/workflows/` — GitHub Actions CI running `npm ci --ignore-scripts` and `npm test` in `bot/`

## Quick start

1. Install Node.js `24.22.1` (matching `bot/.node-version`).
2. Install exact dependencies and run the test suite:

```powershell
cd bot
npm ci
npm test
```

3. Copy `bot/.env.example` to `bot/.env` and fill in your values (see [Setup and deployment](docs/setup-and-deployment.md)).
4. Start the bot locally:

```powershell
cd bot
npm start
```

## Documentation

Start at the [documentation index](docs/README.md):

- [Commands reference](docs/commands.md)
- [Configuration, content, and HTTP endpoints](docs/configuration.md)
- [Setup and deployment](docs/setup-and-deployment.md)
- [Testing and CI](docs/testing.md)
- [Troubleshooting and log errors](docs/troubleshooting.md)
