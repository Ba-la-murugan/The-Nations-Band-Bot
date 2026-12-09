# Commands Reference

The bot listens to incoming messages across all BAND chats the bot account belongs to (`CHANNEL_IDS=*` by default) and replies to recognized `!` and `;` commands.

- **`puppeteer` (default):** uses one shared headless Chromium session to watch incoming chats and send replies.
- **`ws` (fallback):** text-only WebSocket transport using `WS_URL`, `AUTH_TOKEN`, and comma-separated `CHANNEL_IDS`.

The bot always ignores its own messages (`BOT_USER_NO`) so its replies never trigger loops.

---

## How commands are recognized

A message triggers a command when:
1. It starts with `!` or `;` immediately followed by a letter (`A–Z` or `a–z`).
2. It is not from the bot account itself.
3. The message is within BAND's size limits (`<= 10,000` characters).

Command names are case-insensitive (`!PING`, `;Help`, `!Th17` all work). For `!th<level>` and `!cwlth<level>`, you can attach the number or add a space (`!th17` or `!th 17`).

Normal chatter, bare `!` or `;`, `;)` emoticons, and `! help` (with a space after `!`) are ignored silently.

### Unknown vs admin-only commands
- **Unknown command:** replies `Unknown command: !<word>` and points to `!help`.
- **Admin command sent by a non-admin:** checked strictly by numeric BAND user ID (`ADMIN_USER_NOS` + `bot.admins`), never by display name. Non-admins get:
  ```text
  Unavailable command. Use !help for list of commands.
  ```

---

## Rate limits and cooldowns

| Limit | Value | Purpose |
|---|---|---|
| Per-user per-command cooldown | `5` seconds | Prevents repeat spam from triggering extra Clash API or DB work |
| Per-channel send cap | `10` replies / minute | Protects the bot account from BAND spam blocks (full-clan alerts bypass this cap) |
| Spacing between replies | `1.5` seconds | Sends queued replies steadily instead of bursting |

---

## Public commands

Anyone in a chat the bot belongs to can use these:

| Command | Aliases | What it does |
|---|---|---|
| `!ping` | — | Checks if the bot is alive and shows response time (`Pong! Bot is alive 🟢 (12ms)`) |
| `!help` | — | Lists all public commands (never lists admin commands) |
| `!cwlclans` | — | Shows the live CWL clan list, open spots, states, and links for open clans |
| `!cwl` | — | Explains The Nations lazy CWL |
| `!cwlrules` | — | Shows general CWL rules and battle directions |
| `!clans` | — | Lists all 6 Nations FWA clans with their Clash profile links |
| `!bonus` | — | Explains CWL bonus medal rules |
| `!fwa` | — | Explains Farm War Alliance (FWA) |
| `!links` | `!base`, `!bases` | Shows all FWA base links from highest Town Hall (`TH19`) down to `TH8` |
| `!th<level>` | `!th <level>` | Shows the FWA base link for one Town Hall level (for example `!th17`) |
| `!<custom>` | — | Any custom text command created via `!newcmd` or the Nations Website |

### How `!cwlclans` works
- Reads from the 2-minute background watcher's cached Clash of Clans data (never hits the Clash API directly on a chat command).
- Sorts clans in decreasing league order: `Legend > Titan 1–3 > Champion 1–3 > Master 1–3 > Crystal 1–3 > Gold 1–3 > Silver 1–3 > Bronze 1–3 > Unranked`.
- **Spot rules:**
  - **Unranked** clans default to **15 spots**, counting non-leadership accounts with `TH >= !cwlth`.
  - **All ranked** clans (including Master 1) default to **30 spots**, counting all non-leadership accounts.
  - Leaders can override any clan's spot capacity manually from the Nations Website (`bot.clan_spot_overrides`, `1`–`50`).
- Only `Open` clans show open spot counts and a Clash profile link. Once a clan fills, it locks for that CWL month and posts one alert to `ALERT_CHANNEL_ID` (if configured).

---

## Admin commands

Available only to BAND user numbers in `ADMIN_USER_NOS` (permanent root admins in env) or `bot.admins` (added dynamically with `!setadmin`).

| Command | Syntax | What it does |
|---|---|---|
| `!admin` | `!admin` | Lists all admin commands |
| `!status` | `!status` | Shows transport, chat connection states, uptime, DB status, and game data age (IST) |
| `!addclan` | `!addclan <tag or link> [...]` | Adds CWL clans by tag or Clash link (max 20; never fetches arbitrary URLs) |
| `!removeclan` | `!removeclan <number or tag> [...]` | Removes CWL clans by display number or tag |
| `!cwlth<level>` | `!cwlth<level>` or `!cwlth <level>` | Sets the minimum Town Hall level (`8`–`30`) counted in Unranked CWL clans |
| `!newcmd` | `!newcmd <name> <reply>` | Starts a preview for a new custom command; reply `!confirm` to save or `!cancel` to abort |
| `!editcmd` | `!editcmd` | Interactive numbered wizard to edit built-in texts or custom commands (`!1`, `!set <value>`, `!confirm`) |
| `!setadmin` | `!setadmin @user` or `!setadmin <user_no>` | Previews granting admin access to a mentioned user; reply `!confirm` to save or `!cancel` to abort |
| `!confirm` | `!confirm` | Saves your pending `!newcmd`, `!editcmd`, or `!setadmin` action (expires in 5 minutes) |
| `!cancel` | `!cancel` | Aborts your pending wizard action |
| `!checkweight` | `!checkweight` | Compares counted members in Unranked CWL clans against the Google Sheet war weight list |

*(Note: Deleting custom commands and managing manual clan spot overrides are website-only actions so chat typos cannot wipe commands.)*
