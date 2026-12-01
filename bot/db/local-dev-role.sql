-- local-dev-role.sql
-- Local-only Postgres role used to test the Nations Website's limited grants
-- (SPECS S12, SECURITY T19). It matches the compose.yaml default password and must never
-- be used on the VPS: there the real role and password come from Dokploy.
-- Safe to re-run: the role is only created when it is missing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nations_site') THEN
    CREATE ROLE nations_site LOGIN PASSWORD 'local-dev-only';
  END IF;
END
$$;
