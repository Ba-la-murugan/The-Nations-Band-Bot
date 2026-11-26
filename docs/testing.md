# Testing and Continuous Integration

All automated tests run with Node's built-in test runner (`node --test`) and require **no** network access, real BAND tokens, Clash of Clans keys, or databases.

---

## Running the test suite

From inside `bot/`:

```powershell
npm test
```

Or from the repository root:

```powershell
npm --prefix bot test
```

### Current test files (`bot/test/`)

| File | Tests | What it verifies |
|---|---|---|
| `clash.test.js` | 4 | Tag normalization, fixed proxy URL + `Bearer` key, minimal field extraction, `404`/`notInWar` handling, `10s` timeout, bad shape/HTTP/JSON rejection, token non-leakage |
| `clans.test.js` | 6 | Tag/link extraction without opening links, `!addclan` validation/duplicates/20-clan cap, `!removeclan` pre-removal index resolution + state cascade, `!cwlstarted` / `!cwlnotstarted` target validation + mark overrides, `!cwlth<level>` / `!cwlth <level>` validation + immediate Master 1 spot update, store outage + non-admin refusal |
| `config.test.js` | 3 | `validateEnv` required/optional rules, Phase 2 gates, `ALERT_CHANNEL_ID` subset rule, `validateCommandsConfig` |
| `health.test.js` | 5 | IST timestamp and duration formatters, `/live`, `/`, `405`, `404`, `/health` 10-minute thresholds, `!status`, `createApp` HTTP startup |
| `logger.test.js` | 3 | Raw, URL-encoded, JSON-escaped secret redaction, `Bearer`/`sid`/`authTokenValue` masking, newline/control-char stripping, `LOG_LEVEL` filtering |
| `router.test.js` | 7 | `bot/content/commands.json` startup validation, `!`/`;` command recognition, ignored inputs, public replies, `!links`/`!th` sorting and errors, unknown commands, non-admin refusal on every admin command |
| `rules.test.js` | 7 | Master 1 / Master 2 / Master 3 / fallback spot counting, Leader/Co-Leader exclusion, Master 1 Town Hall filter (`18`/`19`), overflow capping, CWL month calculation (`UTC + 5 days`), monthly locks & 60-day prune cutoff, description rule, and full 6-step clan state priority order |
| `store.test.js` | 5 | D1 schema initialization, clan CRUD + `clan_state` cascade, lock/alert idempotency, text/setting overrides, audit log without text bodies, parameterized REST requests, outages/timeouts/recovery, secret non-leakage |
| `texts.test.js` | 8 | `!settext` & `!setlink` usage (`8`–`30`), immediate `!links`/`!th` updates + restart persistence, `default` resets, URL/length/space/control-char/outage guards, non-admin refusal |
| `watcher.test.js` | 7 | Basic clan states, 2-minute watcher refresh (clan + CWL group) + stale cache retention + pruning, monthly lock idempotency across restarts & month rollover, one-time `"clan is full"` alerts + started/`ALERT_CHANNEL_ID` gating + 10-minute retry/`missed` logging, `!cwlclans` ordering/link-only-for-Open/CWL started & finished/staleness/outage behavior, `createApp` lifecycle |
| `weight.test.js` | 4 | CSV/TSV & Clash link tag parsing, weight-number/HTML rejection, `!checkweight` Master 1 filter (leaders/fillers/`!cwlth`), `30`-line cap + newline sanitization, `10s`/timeout/`>2 MB`/outage guards, zero URL/member leakage, non-admin refusal |
| `ws.test.js` | 11 | Frame decoding (keepalives, `10100` auth, `93001` & legacy `29001` chats, `>64 KB` / `>10,000` char guards, log sanitization), encoders, browser headers, refused login + 3-fast-fail lockout, cooldown/cap/spacing/echo, async error isolation |

### Expected passing output

```text
ℹ tests 70
ℹ suites 0
ℹ pass 70
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

---

## GitHub Actions CI

Every push and pull request runs `.github/workflows/ci.yml`:

- Runs on `ubuntu-latest` with `permissions: contents: read` and `persist-credentials: false`.
- Pins `actions/checkout` and `actions/setup-node` to immutable commit SHAs.
- Reads Node version `24.22.1` from `bot/.node-version`.
- Installs dependencies with `npm ci --ignore-scripts` inside `bot/` and runs `npm test`.

---

## Live verification checklist (in your private test chat)

After deploying to Render:

1. **Public commands:** Send `!ping`, `!help`, `;help`, `!cwl`, `!clans`, `!guide`, `!bonus`, `!fwa`, `!links`, `!base`, `!th15`, `!th 15`, and `!th99`, plus non-commands (`;)`, `! help`) to confirm non-commands get no reply.
2. **Admin gate:**
   - Send `!admin` and `!status` from an account listed in `ADMIN_USER_NOS` and verify the replies.
   - Send `!admin` and `!status` from a non-admin account and verify it receives `"Unavailable command. Use !help for list of commands."`.
3. **HTTP endpoints:** Open `/live` (`200 ok`) and `/health` (`200 status: ok`) in a browser.
4. **Failure alert drill (once):** Temporarily set an invalid `AUTH_TOKEN` on Render, verify `/health` switches to `503` (`status: problem`) and the 30-minute cron job sends an alert email, then restore the valid `AUTH_TOKEN`.

Before each release, also run `npm audit` inside `bot/` and check for any high-risk dependency advisories:

```powershell
cd bot
npm audit
```
