# Local development tasks for the Nations BAND Bot (PLAN R23).
# The bot and browser containers, and so `just dev` / `just db-setup`, arrive with the transport work.
set shell := ["powershell.exe", "-NoLogo", "-Command"]

# Matches the local `db` service in compose.yaml (localhost only).
test_db_url := "postgres://nations_bot:local-dev-only@127.0.0.1:5432/nations"

# Start the local Postgres container and wait until it is healthy.
db:
    docker compose up -d --wait db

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
