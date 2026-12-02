# Commands Reference

The bot listens to incoming chat messages on every configured BAND channel and responds to recognized commands.

Two transports exist, selected with `BAND_TRANSPORT`:

- **`puppeteer` (default):** one shared headless browser session with a tab per bot listens to every configured chat. Replies are typed into BAND's own chat composer, one at a time.
- **`ws` (fallback):** the text-only WebSocket client, using `WS_URL` and `AUTH_TOKEN`.

Either way, the bot ignores messages it sent itself, so its own replies can never trigger another command.

## How command recognition works

A message is treated as a command when **all** of the following are true:

1. It starts with `!` or `;` followed immediately by an ASCII letter (`A–Z` or `a–z`).
2. The sender is **not** the bot account itself (`BOT_USER_NO`) and the message ID (`msgTid`) is not an echo of a reply the bot just sent.
3. The raw WebSocket frame is `<= 65,536` bytes (`64 KB`) and the message text is `<= 10,000` characters.

Rules:
- `;` is treated identically to `!` (`;help` works the same as `!help`).
- Command names are case-insensitive (`!PING`, `!Help`, `;Links`).
- The first whitespace-delimited word is the command; everything after the whitespace is passed as arguments.
- For Town Hall links (`!th<level>`) and Master 1 Town Hall overrides (`!cwlth<level>`), the number may be attached directly (`!th15`) or separated by spaces (`!th 15`).

### Messages the bot ignores silently

| Example input | Why it is ignored |
|---|---|
| `hello everyone` | Does not start with `!` or `;` |
| `;)` | Second character is `)`, not a letter |
| `!!!` | Second character is `!`, not a letter |
| `! help` | Space immediately after `!` |
| `!` or `;` | No command name |

### Unknown vs unavailable commands

- **Unknown command (any user):** If the message starts with `!` or `;` followed by a letter, but does not match any command or alias (for example `!xyz`), the bot replies:
  ```text
  Unknown command: !xyz

  Type !help to see available commands.
  ```
- **Admin command sent by a non-admin:** Checked strictly against `ADMIN_USER_NOS` (the numeric BAND user ID from the incoming frame, never a display name). If the sender is not an admin (or if the user number check fails), the bot logs a warning and replies:
  ```text
  Unavailable command. Use !help for list of commands.
  ```
  Nothing else is sent and no state is changed.

## Rate limits and cooldowns

To protect the bot account from BAND spam blocks and keep chats readable, `bot/src/router.js` and `bot/src/ws/connection.js` enforce three limits:

| Limit | Value | Scope |
|---|---|---|
| Per-user per-command cooldown | `5,000 ms` (5 seconds) | Enforced before running command handlers so repeat requests within `5s` do not trigger game/database work (dropped silently, logged at `DEBUG`) |
| Per-channel send cap | `10` replies per rolling `60` seconds | Excess regular chat replies in that channel are dropped (logged at `DEBUG`); automated CWL full-clan alerts are exempt so flood traffic cannot drop an alert |
| Minimum spacing between sends | `1,500 ms` (1.5 seconds) | Outgoing replies are queued and drained at least 1.5s apart |

---

## Public commands

Anyone in a configured BAND channel can use these commands.

| Command | Aliases | What it does | Status |
|---|---|---|---|
| `!ping` | — | Checks whether the bot is alive | Active |
| `!help` | — | Lists all public commands (never lists admin commands) | Active |
| `!cwl` | — | Shows The Nations CWL rules and info | Active |
| `!clans` | — | Shows The Nations clans overview | Active |
| `!guide` | — | Shows the member guide | Active |
| `!bonus` | — | Shows CWL bonus rules | Active |
| `!fwa` | — | Shows FWA basics | Active |
| `!links` | `!base`, `!bases` | Shows all saved FWA base links sorted highest Town Hall first | Active |
| `!th<level>` / `!th <level>` | — | Shows the FWA base link for one Town Hall level | Active |
| `!cwlclans` | — | Shows the live CWL clan list, open spots, and states | Active |

### Examples of public replies

#### `!ping`
```text
Pong! Bot is alive 🟢
```

#### `!help`
```text
Available Commands (use ! or ;):

  !ping       Check if bot is alive
  !cwlclans   Live CWL clan list and open spots
  !cwl        The Nations CWL rules and info
  !clans      The Nations clans overview
  !guide      Member guide
  !bonus      CWL bonus rules
  !fwa        FWA basics
  !links      All FWA base links (also !base, !bases)
  !th<level>  FWA base link for a TH level (e.g. !th15, !th 15)
  !help       Show this list
```

#### `!th15` or `;th 15`
```text
♻️TH15 FWA Base👉Copy Layout Link: https://link.clashofclans.com/en?action=OpenLayout&id=TH15%3AWB%3AAAAAVAAAAAHixZ2x1n8Q5kcjKac5Ta3R
```

If the Town Hall number is missing (`!th`), non-numeric (`!th abc`), or has no saved link (`!th99`), the bot replies with the available range from `commands.json`:
```text
Invalid TH level. Available Town Halls: TH8 to TH18.

Example: !th15
```

#### `!links` (or `!base`, `!bases`)
Returns the header from `bot/content/commands.json` (`responses.linksHeader`), a blank line, and every configured Town Hall level sorted from highest (`TH18`) down to lowest (`TH8`), with each level label followed by its `https://link.clashofclans.com/...` URL.

#### `!cwlclans`
Answers directly from the two-minute background watcher's cached game data (never calls the Clash API per chat message). Clans are ordered with Master 1 first, then Master 2, Master 3, and others, then by add time. Only `Open` clans show spot counts and a Clash profile link:
```text
Nations CWL clans:
1. Clan A (Master 1): Open, 10/15 filled, 5 spots open
https://link.clashofclans.com/en?action=OpenClanProfile&tag=2PYLQGRJ
2. Clan B (Master 1): Full
3. Clan C (Master 2): CWL started. Join only for your attacks.
4. Clan D (Master 2): Not open yet
5. Clan E (Master 3): CWL finished
```
When a clan has no cached game snapshot yet, it shows `no data right now`. If the oldest cached clan data is more than 5 minutes old, a final line shows `Data from <YYYY-MM-DD HH:MM:SS> IST`. If no clans are listed, it replies `No CWL clans are listed yet.`; if the database cannot be reached, `The clan list is not available right now.`.

---

## Admin commands

Only BAND user numbers listed in `ADMIN_USER_NOS` can run these commands.

| Command | Syntax | What it does | Status |
|---|---|---|---|
| `!admin` | `!admin` | Lists all admin commands and their descriptions | Active |
| `!status` | `!status` | Shows per-channel connection state, uptime, last login failure, database status, and game data age (in IST) | Active |
| `!addclan` | `!addclan <clan> [...]` | Adds CWL clans by tag or Clash link (max 20) | Active |
| `!removeclan` | `!removeclan <clan> [...]` | Removes CWL clans by list number or tag | Active |
| `!cwlstarted` | `!cwlstarted <clan> [...]` | Marks clan(s) as CWL started for the current CWL month | Active |
| `!cwlnotstarted` | `!cwlnotstarted <clan> [...]` | Marks clan(s) as CWL not started for the current CWL month | Active |
| `!cwlth<level>` | `!cwlth<level>` or `!cwlth <level>` | Sets the Master 1 Town Hall level (`8`–`30`) | Active |
| `!settext` | `!settext <name> <text\|default>` | Updates or resets one of the 6 bot texts | Active |
| `!setlink` | `!setlink th<level> <url\|default>` | Adds, updates, or resets a Town Hall base link | Active |
| `!checkweight` | `!checkweight` | Checks Master 1 counted members against the war weight list | Active |

### Examples of active admin replies

#### `!admin`
```text
Admin commands:
  !admin - List admin commands
  !status - Show bot health and connections
  !addclan - Add CWL clans to the list
  !removeclan - Remove CWL clans from the list
  !cwlstarted - Mark clan(s) as CWL started
  !cwlnotstarted - Mark clan(s) as CWL not started
  !cwlth<level> - Set Master 1 Town Hall level
  !settext - Update a bot text
  !setlink - Add or update a base link
  !checkweight - Check Master 1 war weight list
```

#### `!status`
All timestamps in `!status` use `YYYY-MM-DD HH:MM:SS IST` (UTC+05:30). The first line names the active transport. When the database or game data is not configured, those lines report `not set up`:
```text
Transport: puppeteer
Chat C-ExampleChat01: connected (since 2026-12-02 10:15:00 IST)
Uptime: 1h 23m 45s
Last login failure: none
Database: ok
Game data: 45s old
```

#### `!addclan <tag or link> [...]`
Validates every tag (accepting `#` or no `#`, lowercase, `O` -> `0`, or a Clash link's `tag=` value without ever opening the URL), checks the Clash API for each new clan, enforces the 20-clan limit, and logs the change:
```text
Added: Example Clan (Master League I)
Skipped: #2UVCJ890 (already listed)
```

#### `!removeclan <number or tag> [...]`
Resolves every item against the current list order before removing anything, deletes the clan's saved monthly state in the same step, and logs the change:
```text
Removed: Example Clan
```

#### `!cwlstarted` and `!cwlnotstarted <number or tag> [...]`
Marks one or more listed clans (resolved by current `!cwlclans` number, tag, or Clash link) for the current CWL month in `clan_state` and logs the admin change:
```text
Marked as started: Example Clan
```
```text
Marked as not started: Example Clan
```
A newer mark replaces the older one for that CWL month and takes effect immediately in `!cwlclans`.

#### `!cwlth<level>` or `!cwlth <level>`
Sets the Master 1 counted Town Hall (`8`–`30` whole integer) in `settings`, logs the change, and updates Master 1 spot calculations immediately:
```text
Master 1 now counts only TH19 accounts.
```
Invalid or out-of-range levels return the usage text without modifying saved settings.

#### `!settext <name> <text|default>`
Updates or resets one of the 6 saved texts (`help`, `cwl`, `clans`, `guide`, `bonus`, `fwa`) in `texts`, updates live replies immediately, persists across restarts, and logs the change without recording message content:
```text
Saved: guide
```
Passing `default` deletes the saved override and restores the starting text from `bot/content/commands.json`:
```text
Back to the starting text: guide
```
Texts longer than `2000` characters, empty texts, or texts containing control characters other than line breaks are refused without modifying saved state. If the database is unreachable, the existing reply stays active.

#### `!setlink th<level> <link|default>`
Adds, updates, or resets a Town Hall (`8`–`30`) base link in `texts`, updating `!links` and `!th<level>` immediately and across restarts:
```text
Saved the TH19 link.
```
The link must start with `https://link.clashofclans.com/`, contain no spaces or control characters, and be at most `300` characters. Passing `default` removes the saved link and falls back to `bot/content/commands.json` (if that level has a starting link):
```text
Back to the starting TH15 link.
```
If the level has no starting link in `bot/content/commands.json`, it is removed completely (`Removed the saved TH19 link.`). Invalid links, out-of-range levels (`<8` or `>30`), or database outages leave the active links untouched.

#### `!checkweight`
Downloads the secret war weight CSV/TSV export URL (`WEIGHT_LIST_URL`, `10s` timeout, max `2 MB`), collects all Clash player tags (`#...` or Clash profile `tag=` links), and compares them against the counted members of all cached `Master League I` clans (respecting the current `!cwlth` level and skipping leaders/fillers). Nothing from the list is cached or logged:
```text
Not on the war weight list:
PlayerOne (#2PYLQGR0)
PlayerTwo (#9V8U2L0Q)
```
Shows up to `30` lines followed by `and <n> more` if longer, or `Everyone in the Master 1 clans is on the list.` when every counted Master 1 member is listed. Returns dedicated messages when `WEIGHT_LIST_URL` is unset, unreadable/too large, or contains no tags yet.

Possible per-chat states reported by `!status`:
- `connected` — the chat tab is open and listening (browser mode), or the socket is authenticated with a session ID (WebSocket mode).
- `reconnecting` — the browser or socket is reconnecting with backoff.
- `needs a new token` — BAND refused the login: the saved browser session is signed out, or the WebSocket handshake returned no `sid` (or closed three times quickly).

---

## How CWL spots are counted (`cwl/rules.js`)

`bot/content/commands.json` defines the spot capacity for each war league (`leagueSpots`):

| League name | Short label | Spots |
|---|---|---|
| `Master League I` | `Master 1` | `15` |
| `Master League II` | `Master 2` | `30` |
| `Master League III` | `Master 3` | `30` |
| `default` (any other league) | *(league name)* | `30` |

Counted members include every member in the clan **except**:
1. Members with the in-game role `leader` or `coLeader`.
2. In `Master League I` only, members whose Town Hall level is not the Master 1 Town Hall (`18` by default, or updated via `!cwlth<level>`).

- **Filled spots:** `min(countedMembers, spots)` (capped at `spots`, never overflowing).
- **Open spots:** `max(0, spots - filled)` (never negative).

*Example:* A `Master League I` clan with `15` members — `2` leaders and `3` accounts below TH18 — has `10` counted members: `10/15 filled, 5 spots open`.

---

## CWL month and clan states (`cwl/rules.js`)

- **CWL month (`YYYY-MM`):** calculated from the UTC calendar date **5 days after the current time** (so October 31 already resolves to November, and November 26 already resolves to December).
- **Full state priority order (first match wins):**
  1. **Admin mark for this CWL month:** `started` gives `CWL started` (even if game data is currently missing). `not_started` skips steps 2 and 3.
  2. **Game CWL group (matching current CWL month):** `preparation` or `inWar` gives `CWL started`; `ended` gives `CWL finished`. Other seasons, `notInWar`, or `404` are ignored.
  3. **Clan description:** case-insensitive description contains `started` and does not contain `not started` -> `CWL started`.
  4. **Monthly lock or capacity:** locked for the current CWL month (kept across restarts even if members leave) or `countedMembers >= spots` -> `Full`.
  5. **Join type:** `closed` or `inviteOnly` -> `Not open yet`.
  6. **Default:** `Open`.
  *(If cached clan data is missing and step 1 did not set `started`, the clan shows `no data right now`.)*
- **Monthly lock (`cwl/watcher.js`):** when the 2-minute poll sees a listed clan reach its spots (`countedMembers >= spots`), it saves a lock in `clan_state` for the current CWL month. Locks reset automatically when the next CWL month begins, and old `clan_state` rows are pruned 60 days after ending.
- **"Clan is full" alert (`ALERT_CHANNEL_ID`):** right after a new monthly lock is saved — if `ALERT_CHANNEL_ID` is configured and the clan is not already `CWL started` or `CWL finished` — the bot posts once to `ALERT_CHANNEL_ID` (keeping the 1.5-second send gap):
  ```text
  <name> (<league>) is full: <filled>/<spots>. Time to close it and start CWL.
  ```
  It then records `full_alert_sent_at` in `clan_state` so the alert is never sent twice for that CWL month (including after restarts). If the alert channel is disconnected, it retries on each 2-minute check for up to 10 minutes before logging the alert as `missed`.
