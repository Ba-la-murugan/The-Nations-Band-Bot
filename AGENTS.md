# AGENTS.md: Nations BAND Bot

Public engineering guide for contributors and coding agents working in this repository.

## Project overview

- **Purpose:** Node.js BAND chat bot for The Nations CWL tracking and FWA base links. Answers `!` and `;` commands across configured BAND chats (`!cwlclans`, `!links`, `!th<level>`, `!addclan`, `!removeclan`, `!settext`, `!setlink`, `!cwlstarted`, `!cwlnotstarted`, `!cwlth<level>`, `!checkweight`, `!admin`, `!status`), supports text replies and image uploads, and shares a Postgres database (`nations`, schema `bot`) with the Nations Website (`site` schema).
- **Stack:** Pinned Node.js (`bot/.node-version`), `puppeteer-core` (primary transport against a shared `chrome-headless-shell` container with isolated `createBrowserContext()`), `ws` (`protocol.js` + `connection.js` retained as `BAND_TRANSPORT=ws` fallback), `pg` (node-postgres, parameterized `$1` queries), `dotenv`.
- **Game data:** Fixed Clash of Clans RoyaleAPI proxy (`https://cocproxy.royaleapi.dev/v1`).
- **Hosting & CI:** GitHub Actions runs tests (`postgres:17` service), security lint, and `npm audit`, builds `bot/Dockerfile`, pushes to GHCR, and triggers Dokploy deployment on a Linux VPS. No public HTTP URL is exposed; internal `/live` checks container health (`Order: stop-first`, `FailureAction: rollback`), and Healthchecks.io monitors heartbeat pings.

## Repository layout

- `bot/src/`: application source (`index.js`, `config.js`, `transport/`, `ws/`, `router.js`, `permissions.js`, `texts.js`, `clash.js`, `cwl/rules.js`, `cwl/clans.js`, `cwl/watcher.js`, `weight.js`, `store.js`, `health.js`, `logger.js`).
- `bot/content/commands.json`: default public texts, FWA base links, and league spot capacities.
- `bot/migrations/`: numbered add-only SQL migration files targeting schema `bot`.
- `bot/db/site-user.sql`: least-privilege PostgreSQL grants for the website's read/limited-write role on schema `bot`.
- `bot/test/`: `node --test` automated test suite (runs against mocked transports/API + local/CI `postgres:17`).
- `bot/scripts/check-security-invariants.js`: static security invariant check (`npm run lint:security`).
- `bot/Dockerfile`, `bot/.dockerignore`, `bot/.env.example`, `bot/.node-version`.
- `compose.yaml`, `justfile`: local Docker stack (`bot` + pinned `chrome-headless-shell` `browser` + `postgres:17` `db`).
- `docs/`: standalone public documentation (`docs/README.md` index).
- `.github/workflows/`: CI tests, security checks, and GHCR/Dokploy release workflow.

## How to run and test

- With `just` + Docker Desktop: `just db-setup`, `just up`, `just dev`, `just build`, `just rebuild`, `just test`, `just lint`, `just down`, `just logs`.
- Plain Node.js (with a local `postgres:17` database configured in `bot/.env`):
  - `cd bot && npm ci`
  - `npm test`
  - `npm run lint:security`
  - `npm audit --audit-level=high`

## Engineering & security rules

- Never read, print, log, or commit `.env` files, cookies, `localStorage` payloads, `AUTH_TOKEN`, `COC_API_TOKEN`, `DATABASE_URL`, `HEARTBEAT_URL`, or `WEIGHT_LIST_URL`.
- Primary browser transport must use multi-process `chrome-headless-shell` with `--init`, proper `/dev/shm` sizing, hard memory limit, isolated `createBrowserContext()`, `*.band.us` origin allowlisting, encrypted session persistence, and `browser.on('disconnected', () => process.exit(1))` — never `--single-process` or unlimited 24/7 open chat tabs. Keep `BAND_TRANSPORT=ws` functional as fallback.
- Never fetch or open user-supplied URLs in chat commands (`!addclan` parses only `tag=` and validates the strict Clash tag alphabet).
- Every SQL query uses `$1`, `$2` parameters; never store member names or player tags; migrations are add-only and never grant permissions to external roles (`bot/db/site-user.sql` owns website grants and must remain verified by negative authz tests).
- Every admin command enforces numeric `ADMIN_USER_NOS` before execution and must have a negative authorization test.
- `bot/src/cwl/rules.js` remains pure (clock time and game payloads passed as arguments). `!cwlclans` reads only the watcher cache.
- Internal HTTP endpoints (`/live`, `/health`) never expose chat IDs, user numbers, clan data, cookies, or secrets.
- Keep `docs/` synchronized with code and configuration changes, using placeholder-only examples.
