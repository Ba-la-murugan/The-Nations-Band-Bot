-- site-user.sql
-- Least-privilege grants for the Nations Website's Postgres role on schema "bot" (SECURITY T19, V-08).
-- Run this once on the VPS database as the bot's user (or an admin), AFTER the migrations.
-- If the website's role has another name, replace "nations_site" everywhere in this file.
--
-- Deliberately NOT granted: bot.clans, bot.clan_state, bot.changes, bot.schema_migrations,
-- bot.band_session, and no CREATE on schema "bot".

GRANT USAGE ON SCHEMA bot TO nations_site;

-- Read what the website shows, write only the content it edits.
GRANT SELECT ON bot.settings, bot.texts, bot.board, bot.text_defaults, bot.command_names, bot.commands, bot.clan_spot_overrides TO nations_site;
GRANT INSERT, UPDATE, DELETE ON bot.texts, bot.commands, bot.clan_spot_overrides TO nations_site;

-- Keep the boundaries explicit even if rights were granted by hand earlier.
REVOKE ALL ON bot.clans, bot.clan_state, bot.changes, bot.schema_migrations, bot.band_session, bot.admins FROM nations_site;
REVOKE INSERT, UPDATE, DELETE ON bot.settings, bot.board, bot.text_defaults, bot.command_names FROM nations_site;
REVOKE CREATE ON SCHEMA bot FROM nations_site;
