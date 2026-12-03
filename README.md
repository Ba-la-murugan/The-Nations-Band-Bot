# Nations BAND Bot

A Node.js chat bot for The Nations' BAND chats that replies to `!` and `;` commands with FWA base links, alliance guides, and live CWL clan information.

## What it does

- Connects to one or more BAND group chats through a shared headless browser (`puppeteer-core` + `chrome-headless-shell`), with the WebSocket client kept as a text-only fallback (`BAND_TRANSPORT=ws`).
- Recognizes commands starting with `!` or `;` (for example `!help`, `;ping`, `!th15`, `!links`) and enforces per-user cooldowns and per-channel send limits.
- Enforces admin access strictly by numeric BAND user ID (`ADMIN_USER_NOS`) before running privileged commands such as `!admin` and `!status`.
- Tracks CWL clans, open spots, and monthly states in Postgres (schema `bot`), shared with the Nations Website.
- Stores the BAND browser session encrypted (AES-256-GCM) in Postgres, never as a file on container disk.
- Serves plain-text `/`, `/live`, and `/health` endpoints on an internal port only, and pings Healthchecks.io while everything is healthy.
- Redacts configured secrets and strips control characters/newlines from all log lines.

## What it does not do

- It is not a web dashboard or website; all user interaction happens inside BAND chats.
- It has no public URL: the container is only reachable inside the Docker/Dokploy network.
- It does not store chat transcripts, member names, member tags, or war weight lists.
- It does not auto-install or auto-update dependencies at runtime; exact versions are pinned in `bot/package-lock.json`.

## Repository layout

- `bot/` — The Node.js application:
  - `src/` — Source modules: `index.js`, `config.js`, `store.js`, `clash.js`, `cwl/`, `router.js`, `permissions.js`, `texts.js`, `weight.js`, `health.js`, `heartbeat.js`, `logger.js`, `transport/` (`index.js`, `puppeteer.js`, `session.js`), and the `ws/` fallback (`connection.js`, `protocol.js`)
  - `content/commands.json` — Default public command texts, FWA base links, reply templates, and league spot capacities
  - `migrations/` — Add-only SQL migrations for schema `bot`
  - `db/site-user.sql` — Least-privilege grants for the Nations Website role
  - `scripts/` — `check-security-invariants.js`, `migrate.js`, `save-session.js`
  - `test/` — Node test suite (`node --test`)
  - `Dockerfile`, `.env.example`, `.node-version` (`24.22.1`)
- `compose.yaml` — Local `bot` + `browser` (chrome-headless-shell) + `db` (postgres:17) stack
- `justfile` — `db-setup`, `dev`, `test`, `lint`, `logs`, `down`
- `docs/` — Setup, configuration, commands, testing, and troubleshooting guides
- `.github/workflows/ci.yml` — Tests against `postgres:17`, GHCR image build, and the Dokploy deploy webhook

## Quick start (Docker)

1. Install Docker Desktop (and optionally `just`).
2. Create the environment file and fill it in:

```powershell
Copy-Item bot\.env.example bot\.env
```

3. Create the local database schema and start the stack:

```powershell
just db-setup
just up   # background; use "just dev" to see the logs instead
```

4. Run the full test suite (includes the Postgres tests):

```powershell
just test
```

Without Docker, you can run the unit tests only:

```powershell
cd bot
npm ci
npm test
```

## Configuration at a glance

| Setting | Needed for |
|---|---|
| `BAND_TRANSPORT`, `BROWSER_URL`, `SESSION_ENCRYPTION_KEY` | Browser transport (default) |
| `AUTH_TOKEN`, `WS_URL` | WebSocket fallback only |
| `BOT_USER_NO`, `CHANNEL_IDS` | Always |
| `DATABASE_URL` | Clans, texts, locks, and the saved session |
| `ADMIN_USER_NOS`, `ALERT_CHANNEL_ID` | Admin commands and the "clan is full" alert |
| `COC_API_TOKEN` | Clash of Clans game data |
| `WEIGHT_LIST_URL`, `HEARTBEAT_URL` | `!checkweight` and Healthchecks.io pings |

Full details: [Configuration](docs/configuration.md).

## Documentation

- [Documentation index](docs/README.md)
- [Commands reference](docs/commands.md)
- [Configuration, content, database, and HTTP endpoints](docs/configuration.md)
- [Setup and deployment](docs/setup-and-deployment.md)
- [Testing and CI](docs/testing.md)
- [Troubleshooting and log errors](docs/troubleshooting.md)
