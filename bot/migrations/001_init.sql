-- 001_init.sql
-- Creates the bot's tables in schema "bot" (SPECS S12, PLAN R23 straight to Postgres).
-- Add-only: never edit an applied migration; add a new numbered file instead.
-- The bot's own Postgres user owns schema "bot" and runs this with search_path = bot.

CREATE TABLE IF NOT EXISTS bot.clans (
  tag       TEXT PRIMARY KEY,
  name      TEXT NOT NULL,
  added_by  BIGINT NOT NULL CHECK (added_by > 0),
  added_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS bot.clan_state (
  tag                TEXT NOT NULL REFERENCES bot.clans (tag) ON DELETE CASCADE,
  cwl_month          TEXT NOT NULL CHECK (cwl_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  locked_at          TIMESTAMPTZ,
  full_alert_sent_at TIMESTAMPTZ,
  admin_mark         TEXT CHECK (admin_mark IN ('started', 'not_started')),
  marked_by          BIGINT,
  marked_at          TIMESTAMPTZ,
  PRIMARY KEY (tag, cwl_month)
);

CREATE INDEX IF NOT EXISTS clan_state_month_idx ON bot.clan_state (cwl_month);

CREATE TABLE IF NOT EXISTS bot.texts (
  name       TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_by BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS bot.settings (
  name       TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_by BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS bot.changes (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  changed_at    TIMESTAMPTZ NOT NULL,
  admin_user_no BIGINT NOT NULL,
  kind          TEXT NOT NULL,
  target        TEXT NOT NULL
);
