-- 004_clan_spot_overrides.sql
-- Manual per-clan CWL spot capacity overrides editable by website leaders.
-- Add-only: never grant permissions to external roles here; bot/db/site-user.sql owns grants.

CREATE TABLE IF NOT EXISTS bot.clan_spot_overrides (
  tag        TEXT PRIMARY KEY CHECK (tag ~ '^#[0289CGJLPQRUVY]{3,12}$'),
  spots      INTEGER NOT NULL CHECK (spots >= 1 AND spots <= 50),
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
