-- 006_board_badge.sql
-- Clan badge image URL on the B1 board snapshot, shown beside clan names on the website.
-- Add-only: never grant permissions to external roles here; bot/db/site-user.sql owns grants.

ALTER TABLE bot.board
  ADD COLUMN IF NOT EXISTS badge_url TEXT;
