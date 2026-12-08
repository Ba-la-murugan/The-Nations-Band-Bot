# Local development tasks for the Nations BAND Bot (PLAN R23, T-P1-13).
set shell := ["powershell.exe", "-NoLogo", "-Command"]

# Stable Compose project identity, matching the top-level `name:` in compose.yaml.
# Passing it explicitly keeps every recipe on the same resources even when
# COMPOSE_PROJECT_NAME is exported in the shell.
project := "nations-band-bot"
compose := "docker compose --project-name " + project

# Matches the local `db` service in compose.yaml (localhost port 5433).
local_db_url := "postgres://nations_bot:local-dev-only@127.0.0.1:5433/nations"
test_db_url := "postgres://nations_bot:local-dev-only@127.0.0.1:5433/nations_test"

# Start the local stack in the background; rebuilds only a missing image.
up:
    {{compose}} up -d --remove-orphans

# Start the local Postgres container and wait until it is healthy.
db:
    {{compose}} up -d --wait db

# Create the local schema, website test role, migrations, and grants (SPECS S12).
db-setup: db
    {{compose}} exec -T db psql -U nations_bot -d nations -v ON_ERROR_STOP=1 -c "CREATE SCHEMA IF NOT EXISTS bot AUTHORIZATION nations_bot;"
    {{compose}} exec -T db psql -U nations_bot -d nations -v ON_ERROR_STOP=1 -f /sql/local-dev-role.sql
    $env:DATABASE_URL = "{{local_db_url}}"; node bot/scripts/migrate.js
    {{compose}} exec -T db psql -U nations_bot -d nations -v ON_ERROR_STOP=1 -f /sql/site-user.sql

# Run the bot with the browser and database, attached logs (first run builds).
dev: db
    {{compose}} up bot

# Build this project's images explicitly, without restarting anything.
build:
    {{compose}} build

# Rebuild this project's images and restart the stack on the fresh image.
rebuild:
    {{compose}} build
    {{compose}} up -d --remove-orphans

# Stop this project's containers and networks; images and volumes are kept.
down:
    {{compose}} down --remove-orphans

# Follow the container logs.
logs:
    {{compose}} logs -f

# Static security invariant check (no database needed).
lint:
    npm --prefix bot run lint:security

# Import the locally captured BAND session into local Postgres and start/restart the bot.
save-session: db
    $env:DATABASE_URL = "{{local_db_url}}"; node bot/scripts/save-session.js dev-secrets/band-session.json
    {{compose}} up -d --force-recreate bot

# Capture fresh BAND cookies from Brave, import them into local Postgres, and start/restart the bot.
login: db
    node dev-secrets/fetch-secrets.js --no-import
    $env:DATABASE_URL = "{{local_db_url}}"; node bot/scripts/save-session.js dev-secrets/band-session.json
    {{compose}} up -d --force-recreate bot

# Stream your local captured BAND session straight into the VPS bot container over SSH (no file written to VPS disk) and restart it.
# Usage: just push-session root@your-vps-ip your-bot-container-name
push-session host container:
    Get-Content -Raw dev-secrets/band-session.json | ssh {{host}} "docker exec -i {{container}} node scripts/save-session.js - && docker restart {{container}}"

# Everything that needs no database; the Postgres tests are skipped.
test-unit:
    npm --prefix bot test

# Full test suite against an isolated local `nations_test` database (never touches your live session).
test: db
    $val = ({{compose}} exec -T db psql -U nations_bot -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'nations_test'" | Out-String).Trim(); if ($val -ne "1") { {{compose}} exec -T db psql -U nations_bot -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE nations_test OWNER nations_bot;" }
    {{compose}} exec -T db psql -U nations_bot -d nations_test -v ON_ERROR_STOP=1 -c "CREATE SCHEMA IF NOT EXISTS bot AUTHORIZATION nations_bot;"
    $env:TEST_DATABASE_URL = "{{test_db_url}}"; npm --prefix bot test
