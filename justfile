set shell := ["powershell.exe", "-NoLogo", "-Command"]

project := "nations-band-bot"
compose := "docker compose --project-name " + project

local_db_url := "postgres://nations_bot:local-dev-only@127.0.0.1:5433/nations"
test_db_url := "postgres://nations_bot:local-dev-only@127.0.0.1:5433/nations_test"

up:
    {{compose}} up -d --remove-orphans

db:
    {{compose}} up -d --wait db

db-setup: db
    {{compose}} exec -T db psql -U nations_bot -d nations -v ON_ERROR_STOP=1 -c "CREATE SCHEMA IF NOT EXISTS bot AUTHORIZATION nations_bot;"
    {{compose}} exec -T db psql -U nations_bot -d nations -v ON_ERROR_STOP=1 -f /sql/local-dev-role.sql
    $env:DATABASE_URL = "{{local_db_url}}"; node bot/scripts/migrate.js
    {{compose}} exec -T db psql -U nations_bot -d nations -v ON_ERROR_STOP=1 -f /sql/site-user.sql

dev: db
    {{compose}} up bot

build:
    {{compose}} build

rebuild:
    {{compose}} build
    {{compose}} up -d --remove-orphans

down:
    {{compose}} down --remove-orphans

logs:
    {{compose}} logs -f

lint:
    npm --prefix bot run lint:security

save-session: db
    $env:DATABASE_URL = "{{local_db_url}}"; node bot/scripts/save-session.js dev-secrets/band-session.json
    {{compose}} up -d --force-recreate bot

login: db
    node dev-secrets/fetch-secrets.js --no-import
    $env:DATABASE_URL = "{{local_db_url}}"; node bot/scripts/save-session.js dev-secrets/band-session.json
    {{compose}} up -d --force-recreate bot

push-session host container:
    Get-Content -Raw dev-secrets/band-session.json | ssh {{host}} "docker exec -i {{container}} node scripts/save-session.js - && docker restart {{container}}"

test-unit:
    npm --prefix bot test

test: db
    $val = ({{compose}} exec -T db psql -U nations_bot -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'nations_test'" | Out-String).Trim(); if ($val -ne "1") { {{compose}} exec -T db psql -U nations_bot -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE nations_test OWNER nations_bot;" }
    {{compose}} exec -T db psql -U nations_bot -d nations_test -v ON_ERROR_STOP=1 -c "CREATE SCHEMA IF NOT EXISTS bot AUTHORIZATION nations_bot;"
    $env:TEST_DATABASE_URL = "{{test_db_url}}"; npm --prefix bot test
