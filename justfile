# Local development tasks for the Nations BAND Bot (PLAN R23, T-P1-13).
set shell := ["powershell.exe", "-NoLogo", "-Command"]

# Matches the local `db` service in compose.yaml (localhost only).
test_db_url := "postgres://nations_bot:local-dev-only@127.0.0.1:5432/nations"

# Start the local Postgres container and wait until it is healthy.
db:
    docker compose up -d --wait db

# Create the local schema, website test role, migrations, and grants (SPECS S12).
db-setup: db
    docker compose exec -T db psql -U nations_bot -d nations -v ON_ERROR_STOP=1 -c "CREATE SCHEMA IF NOT EXISTS bot AUTHORIZATION nations_bot;"
    docker compose exec -T db psql -U nations_bot -d nations -v ON_ERROR_STOP=1 -f /sql/local-dev-role.sql
    $env:DATABASE_URL = "{{test_db_url}}"; node bot/scripts/migrate.js
    docker compose exec -T db psql -U nations_bot -d nations -v ON_ERROR_STOP=1 -f /sql/site-user.sql

# Build and run the bot with the shared browser and database (attached logs).
dev: db
    docker compose up --build bot

# Build only the bot image.
build:
    docker compose build bot

# Stop the local containers.
down:
    docker compose down

# Follow the container logs.
logs:
    docker compose logs -f

# Static security invariant check (no database needed).
lint:
    npm --prefix bot run lint:security

# Everything that needs no database; the Postgres tests are skipped.
test-unit:
    npm --prefix bot test

# Full test suite against the local Postgres container.
test: db
    $env:TEST_DATABASE_URL = "{{test_db_url}}"; npm --prefix bot test
