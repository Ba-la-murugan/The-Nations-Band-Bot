# Testing and Continuous Integration

All automated tests run with Node's built-in test runner (`node --test`). Most need **no** network access, real BAND tokens, Clash of Clans keys, or database. The Postgres tests are the exception: they need a real `postgres:17` and are skipped (not failed) when `TEST_DATABASE_URL` is unset.

---

## Running the test suite

Everything, including the Postgres tests, from the repository root with Docker running:

```powershell
just test
```

That starts the local `db` container, sets `TEST_DATABASE_URL`, and runs the suite. Without a database:

```powershell
just test-unit
# or
npm --prefix bot test
```

Static security checks run separately (and in CI):

```powershell
just lint
# or
npm --prefix bot run lint:security
```

`lint:security` runs `bot/scripts/check-security-invariants.js` across `bot/src/**/*.js` and enforces: no dynamic code execution, an outbound HTTP allowlist (`store.js`, `clash.js`, `weight.js`, `heartbeat.js` only), no automatic redirect following (`redirect: "follow"` banned), environment reads only in `config.js`, and parameterized SQL with `$1` arguments.

### Current test files (`bot/test/`)

| File | What it verifies |
|---|---|
| `clash.test.js` | Tag normalization, fixed proxy URL + `Bearer` key, minimal field extraction, `404`/`notInWar` handling, `10s` timeout, bad shape/HTTP/JSON rejection, token non-leakage |
| `clans.test.js` | Tag/link extraction without opening links, `!addclan` validation/duplicates/20-clan cap and concurrent lock serialization, `!removeclan` index resolution + state cascade, `!cwlstarted` / `!cwlnotstarted` validation, `!cwlth` validation and immediate spot update, store outage, non-admin refusal |
| `config.test.js` | `validateEnv` required/optional rules per transport, browser settings, `ALERT_CHANNEL_ID` subset rule, SSRF-host blocking (`WEIGHT_LIST_URL`, `HEARTBEAT_URL`), Postgres URL validation, `validateCommandsConfig` |
| `health.test.js` | IST timestamp and duration formatters, `/live`, `/`, `405`, `404`, strict HTTP security headers, 10-minute health thresholds, `!status` including the transport line, `createApp` HTTP startup |
| `heartbeat.test.js` | Ping only while healthy, generic failure logging, redirect refusal, 10-second timeout, stop/start, and no URL leakage |
| `logger.test.js` | Raw, URL-encoded (upper/lowercase), and JSON-escaped secret redaction; `Bearer`/`sid`/`authTokenValue` masking; newline/control-character stripping; explicit `LOG_LEVEL` filtering |
| `router.test.js` | `commands.json` validation, `!`/`;` recognition, ignored inputs, public replies, `!links`/`!th` sorting and errors, unknown commands, non-admin refusal on every admin command, pre-handler cooldown |
| `rules.test.js` | Master 1/2/3 and fallback spot counting, Leader/Co-Leader exclusion, Master 1 Town Hall filter, overflow capping, CWL month calculation, monthly locks and prune cutoff, description rule, and the six-step clan state order |
| `session-authz.test.js` | The website role cannot read `bot.band_session`, `clans`, `clan_state`, or `changes` (negative authorization against a real Postgres) |
| `session-store.test.js` | Encrypted session round-trip through the store, one row only, tamper/wrong-key rejection, and ciphertext-only storage |
| `store.test.js` | Migrations and idempotent re-runs, clan CRUD with 20-clan guard and cascade, lock/alert idempotency, text/setting overrides, audit log without message bodies, timeouts/outages, the website role's exact grants (negative authz), and `createApp` with and without a database |
| `texts.test.js` | `!settext` and `!setlink` usage (`8`–`30`), immediate `!links`/`!th` updates, restart persistence, invalid stored-override skipping, `default` resets, URL/length/control-character/outage guards, non-admin refusal |
| `transport.test.js` | Transport selection from `BAND_TRANSPORT`, `ws` fallback wiring, puppeteer login detection, chat frame dispatch, own-message filtering, send queue spacing, and `.band.us` request allowlisting |
| `watcher.test.js` | Basic clan states, 2-minute refresh, stale cache retention, monthly lock idempotency across restarts, one-time full alerts with retry, `!cwlclans` ordering/staleness/outage behavior |
| `weight.test.js` | CSV/TSV and Clash-link parsing, weight-number/HTML rejection, manual redirect SSRF blocking, Master 1 filtering, 30-line cap, timeout/2 MB guards, zero URL/member leakage, non-admin refusal |
| `ws.test.js` | Frame decoding (keepalives, `10100` auth, `93001` and legacy chats, strict `uno` digits, size guards), encoders, browser headers and `maxPayload`, refused login and 3-fast-fail lockout, cooldown/cap/spacing/priority alerts/echo, async error isolation |

### Expected output

With a database (`just test`) every test runs; without one (`npm test`) the Postgres groups are skipped:

```text
ℹ tests 119
ℹ pass 105
ℹ fail 0
ℹ skipped 14
```

The skipped tests need `TEST_DATABASE_URL`; they are the store, session-store, and session-authz groups. CI sets it, so a skipped test can never reach `master`.

---

## GitHub Actions CI (`.github/workflows/ci.yml`)

**`test`** (every push and pull request):

- `ubuntu-latest`, `permissions: contents: read`, `persist-credentials: false`.
- A `postgres:17` service container with a `pg_isready` health check and `TEST_DATABASE_URL` exported — the Postgres tests always run.
- Pinned `actions/checkout` and `actions/setup-node` (immutable commit SHAs), Node version from `bot/.node-version`.
- `npm ci --ignore-scripts`, `npm run lint:security`, `npm audit --audit-level=high`, `npm test`.

**`image`** (push to `master` only): builds `bot/Dockerfile` and pushes `ghcr.io/<owner>/<repo>:<sha>` plus `:latest` using `GITHUB_TOKEN`.

**`deploy`** (push to `master` only, after the image): POSTs `DOKPLOY_DEPLOY_WEBHOOK` and fails when the secret is missing, so a release is never silently skipped.

---

## Live verification checklist (in your private test chat)

1. **Public commands:** `!ping`, `!help`, `;help`, `!cwl`, `!clans`, `!guide`, `!bonus`, `!fwa`, `!links`, `!base`, `!th15`, `!th 15`, and `!th99`, plus non-commands (`;)`, `! help`) to confirm non-commands get no reply.
2. **Admin gate:** `!admin` and `!status` from an admin account reply normally; from a non-admin account they reply `"Unavailable command. Use !help for list of commands."`.
3. **Transport checks:** `!status` shows `Transport: puppeteer`, every chat `connected`, and `Database: ok`.
4. **HTTP endpoints:** `/live` returns `200 ok` and `/health` returns `200 status: ok` (inside the Docker network only).
5. **Failure drill (once):** stop the database, confirm `/health` turns `503` and the heartbeat stops, then restore it.

Before each release, run `npm audit` inside `bot/` and check for high-severity advisories:

```powershell
cd bot
npm audit
```
