const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
const { createStore } = require("../src/store");

// The encrypted BAND session is a credential store: the Nations Website role must never
// reach it (SECURITY T1, T19). This is the negative authorization test for that table.
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || "";
const hasDb = TEST_DATABASE_URL.length > 0;

if (process.env.CI && !hasDb) {
  throw new Error("TEST_DATABASE_URL must be set in CI (postgres:17 service container).");
}

function createSilentLogger() {
  return {
    setLevel() {},
    setSecrets() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function dbTest(name, fn) {
  if (hasDb) {
    test(name, fn);
  } else {
    test.skip(`${name} [needs TEST_DATABASE_URL]`, () => {});
  }
}

dbTest("the website role cannot read or write bot.band_session (negative authz)", async (t) => {
  const store = createStore({
    config: { DATABASE_URL: TEST_DATABASE_URL },
    logger: createSilentLogger(),
  });
  const siteUserSql = fs.readFileSync(path.resolve(__dirname, "../db/site-user.sql"), "utf8");
  const roleName = "nations_session_authz_test";
  const password = "authz-session-password";

  const lockPool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  try {
    await lockPool.query("SELECT pg_advisory_lock(7357001)");
    await store.initSchema();
    const admin = await store.query("SELECT current_user AS name");
    try {
      await store.query(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roleName}') THEN CREATE ROLE ${roleName} LOGIN PASSWORD '${password}'; END IF; END $$;`
      );
    } catch {
      t.skip(`cannot create a test role as ${admin[0].name}`);
      return;
    }

    try {
      await store.query(siteUserSql.replaceAll("nations_site", roleName));

      const sitePool = new Pool({
        connectionString: TEST_DATABASE_URL.replace(/\/\/[^@]+@/, `//${roleName}:${password}@`),
        max: 1,
        connectionTimeoutMillis: 2000,
      });
      try {
        // Allowed, so the role itself is proven to work.
        await sitePool.query("SELECT name, value FROM bot.texts");

        // Refused: the session table is not part of the website's job.
        await assert.rejects(() => sitePool.query("SELECT payload FROM bot.band_session"));
        await assert.rejects(() =>
          sitePool.query(
            "INSERT INTO bot.band_session (id, payload, updated_at) VALUES (1, 'v1.a.b.c', now())"
          )
        );
        await assert.rejects(() => sitePool.query("DELETE FROM bot.band_session"));
      } finally {
        await sitePool.end();
      }
    } finally {
      await store.query(`DROP OWNED BY ${roleName}`);
      await store.query(`DROP ROLE IF EXISTS ${roleName}`);
    }
  } finally {
    await lockPool.query("SELECT pg_advisory_unlock(7357001)").catch(() => {});
    await lockPool.end();
    await store.close();
  }
});
