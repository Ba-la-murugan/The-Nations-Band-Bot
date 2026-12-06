-- 003_site_contract.sql
-- Post-v1 Nations Website contract tables (B1-B5, SECURITY T19).
-- Add-only: never grant permissions to external roles here; bot/db/site-user.sql owns grants.

-- Allow website leaders (text actor IDs) to edit bot.texts without breaking BIGINT BAND user numbers.
ALTER TABLE bot.texts
  ALTER COLUMN updated_by SET DEFAULT 0;

ALTER TABLE bot.texts
  ADD COLUMN IF NOT EXISTS updated_by_actor TEXT;

-- B1: Live CWL board snapshot written by the bot's watcher.
CREATE TABLE IF NOT EXISTS bot.board (
  tag        TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  league     TEXT NOT NULL,
  filled     INTEGER NOT NULL CHECK (filled >= 0),
  spots      INTEGER NOT NULL CHECK (spots >= 0),
  state      TEXT NOT NULL,
  cwl_month  TEXT NOT NULL CHECK (cwl_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  sort_order INTEGER NOT NULL DEFAULT 0,
  checked_at TIMESTAMPTZ NOT NULL
);

-- B2: Default reply texts and FWA base links synced from commands.json on startup.
CREATE TABLE IF NOT EXISTS bot.text_defaults (
  name      TEXT PRIMARY KEY,
  value     TEXT NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL
);

-- B2: Built-in bot commands synced from router COMMAND_SPECS on startup.
CREATE TABLE IF NOT EXISTS bot.command_names (
  name        TEXT PRIMARY KEY,
  aliases     TEXT NOT NULL DEFAULT '',
  access      TEXT NOT NULL CHECK (access IN ('public', 'admin')),
  description TEXT NOT NULL,
  synced_at   TIMESTAMPTZ NOT NULL
);

-- B3: Custom text commands editable by website leaders and served by the bot.
CREATE TABLE IF NOT EXISTS bot.commands (
  name       TEXT PRIMARY KEY CHECK (name ~ '^[a-z0-9_]{1,32}$'),
  value      TEXT NOT NULL CHECK (length(value) > 0 AND length(value) <= 2000),
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
