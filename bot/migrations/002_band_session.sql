-- 002_band_session.sql
-- The encrypted BAND browser session (cookies + localStorage) lives in Postgres, never on
-- container disk (NFR-03). The payload is AES-256-GCM ciphertext produced by
-- bot/src/transport/session.js; the key comes from SESSION_ENCRYPTION_KEY.
-- Add-only migration: one row, no plain-text columns.

CREATE TABLE IF NOT EXISTS bot.band_session (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  payload TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
