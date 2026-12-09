-- 005_admins.sql
-- Dynamic bot admins granted via !setadmin in BAND chat (layered on top of env ADMIN_USER_NOS).
-- Add-only: never grant permissions to external roles here; bot/db/site-user.sql owns grants.

CREATE TABLE IF NOT EXISTS bot.admins (
  user_no  BIGINT PRIMARY KEY CHECK (user_no > 0),
  added_by BIGINT NOT NULL CHECK (added_by > 0),
  added_at TIMESTAMPTZ NOT NULL
);
