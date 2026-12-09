# Nations BAND Bot

A Node.js chat bot for The Nations' BAND chats. It replies to `!` and `;` commands with FWA base links, alliance rules, and live Clash of Clans CWL clan spots, backed by Postgres (shared with the Nations Website).

## Quick start

1. Copy the example settings file and fill in your values:
   ```powershell
   Copy-Item bot\.env.example bot\.env
   ```
2. Set up the local database, sign in with your bot profile, and start the stack:
   ```powershell
   just db-setup
   just login
   just logs
   ```
3. Run the full test suite and security check:
   ```powershell
   just test
   just lint
   ```
4. Enable the local pre-commit hook (optional, recommended):
   ```powershell
   git config core.hooksPath .githooks
   ```

## Documentation

All guides live in [`docs/`](docs/README.md):

- [Documentation Overview](docs/README.md) — how the bot works and how all parts connect
- [Commands Reference](docs/commands.md) — every public and admin command (`!ping`, `!cwlclans`, `!links`, `!newcmd`, `!editcmd`, `!setadmin`, etc.)
- [Configuration & Database](docs/configuration.md) — environment variables, `commands.json`, Postgres tables, website permissions, and `/live` + `/health`
- [Setup & Deployment](docs/setup-and-deployment.md) — local Docker stack, `just` commands, capturing BAND sessions, and Dokploy / GitHub Actions deployment
- [Testing, CI & Git Hooks](docs/testing.md) — automated tests, security checks, GitHub Actions CI/CD, and `.githooks/pre-commit`
- [Troubleshooting](docs/troubleshooting.md) — common errors and how to recover quickly
- [Security Policy](SECURITY.md) — threat model, trust boundaries, and secret rotation
