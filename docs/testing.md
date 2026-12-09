# Testing, Continuous Integration, and Git Hooks

All automated tests use Node's built-in test runner (`node --test`). Unit tests need no network, tokens, or database. Postgres integration and permission tests run against a real `postgres:17` instance and are automatically skipped only when `TEST_DATABASE_URL` is unset.

---

## 1. Running tests and checks locally

Run the full suite (unit + Postgres 17 tests against an isolated `nations_test` database so your live BAND session is never touched):

```powershell
just test
```

Run unit tests only (no Docker needed):

```powershell
just test-unit
```

Run static security invariant checks across `bot/src/`, `bot/migrations/`, and `compose.yaml`:

```powershell
just lint
```

Check production dependencies for high-severity advisories:

```powershell
npm --prefix bot audit --audit-level=high
```

---

## 2. Local Git pre-commit hook (`.githooks/pre-commit`)

This repository uses a lightweight native Git hook (zero extra dependencies, runs in ~1 second) instead of a heavier Python `pre-commit` setup. Enable it once on your PC:

```powershell
git config core.hooksPath .githooks
```

Before every `git commit`, `.githooks/pre-commit` automatically:
1. **Blocks secret files** from ever being committed (`.env`, `dev-secrets/`, `secrets-reference/`, `band-session.json`, `*.pem`, `*.key`).
2. **Runs `npm --prefix bot run lint:security`** to verify all code and SQL security invariants.
3. **Validates `bot/content/commands.json`** whenever it is staged so invalid JSON or bad links cannot be committed.

---

## 3. Test coverage (`bot/test/`)

The suite runs **141 tests** across 18 test files covering:
- **Commands & routing:** `router.test.js`, `texts.test.js`, `commands-wizard.test.js` (`!newcmd`, `!editcmd`, `!setadmin` with mention parsing, confirmation isolation, TTL, DB outage guards, and negative authz).
- **CWL & game logic:** `rules.test.js`, `clans.test.js`, `watcher.test.js`, `clash.test.js`, `weight.test.js` (Unranked 15-spot & ranked 30-spot rules, manual website spot overrides, transient DB failure resilience, war weight SSRF guards).
- **Transport & session security:** `transport.test.js`, `ws.test.js`, `session-store.test.js`, `session-authz.test.js` (AES-256-GCM session encryption, `*.band.us` allowlist, wildcard channel discovery, `ws` fallback).
- **Database & website contract:** `store.test.js`, `site-contract.test.js` (idempotent migrations, `bot.board`, `bot.commands`, `bot.clan_spot_overrides`, `bot.admins`, `CHECK` constraints, and negative-authz proof that `nations_site` cannot touch private bot tables).
- **Ops & logging:** `config.test.js`, `health.test.js`, `heartbeat.test.js`, `logger.test.js`, `security-lint.test.js`.

---

## 4. GitHub Actions CI/CD (`.github/workflows/ci.yml`)

Every push to `master`, pull request, or manual `workflow_dispatch` run executes:

1. **`test` job (runs on GitHub):**
   - Pinned Node.js (`bot/.node-version`) + `postgres:17` service container.
   - `npm ci --ignore-scripts`, `npm run lint:security`, `npm audit --audit-level=high`, full `npm test`, production `docker build`, and `docker compose config --quiet`.
2. **`image` job (`master` push / manual dispatch after `test` passes):**
   - Builds `bot/Dockerfile` on GitHub's runners and pushes `ghcr.io/<owner>/<repo>:<sha>` and `:latest` to GHCR.
3. **`deploy` job (`master` push / manual dispatch after `image` passes):**
   - Calls `DOKPLOY_DEPLOY_WEBHOOK` so Dokploy pulls the pre-built GHCR image and restarts with zero building on your VPS.
   - Fails loudly if `DOKPLOY_DEPLOY_WEBHOOK` is missing so a deploy is never silently skipped.

---

## 5. Live verification checklist

1. **Public commands:** `!ping`, `!help`, `!cwl`, `!cwlrules`, `!clans`, `!bonus`, `!fwa`, `!links`, `!th17`, and `!cwlclans`, plus non-commands (`;)`, `! help`).
2. **Admin commands:** `!admin`, `!status`, `!newcmd`, `!editcmd`, `!setadmin @user` + `!confirm`, `!addclan`, `!cwlth18`, `!checkweight` — and confirm non-admins get `Unavailable command...`.
3. **Health endpoints:** internal `/live` returns `200 ok`; `/health` returns `200 status: ok`.
