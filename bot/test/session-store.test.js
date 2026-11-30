const test = require("node:test");
const assert = require("node:assert/strict");
const { createStore } = require("../src/store");
const {
  createSessionCipher,
  createSessionManager,
} = require("../src/transport/session");

// Needs a real Postgres (SPECS S12): locally "just test", on CI the postgres:17 service.
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || "";
const hasDb = TEST_DATABASE_URL.length > 0;

if (process.env.CI && !hasDb) {
  throw new Error("TEST_DATABASE_URL must be set in CI (postgres:17 service container).");
}

function dbTest(name, fn) {
  if (hasDb) {
    test(name, fn);
  } else {
    test.skip(`${name} [needs TEST_DATABASE_URL]`, () => {});
  }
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

let store = null;

test.before(async () => {
  if (!hasDb) return;
  store = createStore({
    config: { DATABASE_URL: TEST_DATABASE_URL },
    logger: createSilentLogger(),
  });
  await store.initSchema();
});

test.after(async () => {
  if (store) await store.close();
});

test.beforeEach(async () => {
  if (!store) return;
  await store.query("TRUNCATE bot.band_session");
});

dbTest("the encrypted BAND session is one row and is never stored as plain text", async () => {
  const cipher = createSessionCipher("db-session-key-0123456789abcdef");
  const manager = createSessionManager({
    cipher,
    store,
    logger: createSilentLogger(),
    now: () => 9000,
  });

  assert.equal(await manager.load(), null);
  assert.equal(
    await manager.save({
      cookies: [{ name: "band_session", value: "first-cookie", domain: ".band.us", path: "/" }],
      origins: [{ origin: "https://www.band.us", localStorage: [{ name: "uno", value: "1" }] }],
    }),
    true
  );

  const loaded = await manager.load();
  assert.equal(loaded.cookies[0].value, "first-cookie");
  assert.equal(loaded.savedAt, 9000);

  await manager.save({
    cookies: [{ name: "band_session", value: "second-cookie", domain: ".band.us", path: "/" }],
    origins: [],
  });

  const rows = await store.query(
    "SELECT count(*)::int AS total, payload FROM bot.band_session GROUP BY payload"
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total, 1);
  assert.equal(rows[0].payload.includes("second-cookie"), false);
  assert.ok(rows[0].payload.startsWith("v1."));

  const again = await manager.load();
  assert.equal(again.cookies[0].value, "second-cookie");
});

dbTest("store refuses a session payload that is not encrypted text", async () => {
  await assert.rejects(() => store.saveSession("plain cookie text", 1000), TypeError);
  assert.equal(await store.getSession(), null);
});

dbTest("an unreadable saved session is ignored instead of stopping the bot", async () => {
  // A row that decrypts with a different key must not crash anything.
  const otherCipher = createSessionCipher("another-session-key-9876543210");
  await store.saveSession(otherCipher.encrypt({ cookies: [], origins: [] }), 1000);

  const manager = createSessionManager({
    cipher: createSessionCipher("db-session-key-0123456789abcdef"),
    store,
    logger: createSilentLogger(),
  });
  assert.equal(await manager.load(), null);
});
