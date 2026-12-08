const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { Pool } = require("pg");
const {
  createStore,
  StoreUnavailableError,
  MigrationError,
  listMigrationFiles,
} = require("../src/store");
const { createApp } = require("../src/index");
const { loadCommandsFile, validateEnv } = require("../src/config");

// These tests need a real Postgres (SPECS S12, TESTING.md). Locally: docker compose up -d db
// and set TEST_DATABASE_URL. On CI the postgres:17 service container provides it.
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

function createSilentLogger(captured = []) {
  return {
    setLevel() {},
    setSecrets() {},
    debug: (...a) => captured.push({ level: "DEBUG", text: a.join(" ") }),
    info: (...a) => captured.push({ level: "INFO", text: a.join(" ") }),
    warn: (...a) => captured.push({ level: "WARN", text: a.join(" ") }),
    error: (...a) => captured.push({ level: "ERROR", text: a.join(" ") }),
  };
}

function makeStore(overrides = {}) {
  return createStore({
    config: { DATABASE_URL: TEST_DATABASE_URL },
    logger: createSilentLogger(),
    ...overrides,
  });
}

let store = null;
let dbLockPool = null;

test.before(async () => {
  if (!hasDb) return;
  dbLockPool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await dbLockPool.query("SELECT pg_advisory_lock(7357001)");
  store = makeStore();
  await store.initSchema();
});

test.after(async () => {
  if (store) await store.close();
  if (dbLockPool) {
    await dbLockPool.query("SELECT pg_advisory_unlock(7357001)").catch(() => {});
    await dbLockPool.end();
    dbLockPool = null;
  }
});

test.beforeEach(async () => {
  if (!store) return;
  await store.query("TRUNCATE bot.clans, bot.texts, bot.settings, bot.changes RESTART IDENTITY CASCADE");
});

dbTest("migrations create every bot table and a second start applies nothing twice", async () => {
  const rows = await store.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'bot' ORDER BY table_name"
  );
  const names = rows.map((row) => row.table_name);
  for (const expected of ["changes", "clan_state", "clans", "schema_migrations", "settings", "texts"]) {
    assert.ok(names.includes(expected), `missing table bot.${expected}`);
  }

  const files = listMigrationFiles();
  assert.ok(files.length >= 1);
  assert.equal(files[0], "001_init.sql");

  const appliedBefore = await store.query("SELECT filename FROM bot.schema_migrations");
  await store.initSchema();
  const appliedAfter = await store.query("SELECT filename FROM bot.schema_migrations");
  assert.deepEqual(appliedAfter.rows, appliedBefore.rows);
});

dbTest("clans are tracked, state cascades on removal, and every change is recorded", async () => {
  await store.addClans(
    [
      { tag: "#2PYLQGRJ", name: "Clan\nOne" },
      { tag: "#2UVCJ890", name: "Clan Two" },
    ],
    1001,
    1000
  );

  assert.deepEqual(await store.listClans(), [
    { tag: "#2PYLQGRJ", name: "Clan One", addedBy: 1001, addedAt: 1000 },
    { tag: "#2UVCJ890", name: "Clan Two", addedBy: 1001, addedAt: 1000 },
  ]);

  await store.setClanMarks(["#2PYLQGRJ"], "2026-12", "started", 1001, 2000);
  await store.lockClan("#2PYLQGRJ", "2026-12", 2500);
  await store.lockClan("#2PYLQGRJ", "2026-12", 9999);
  await store.markFullAlertSent("#2PYLQGRJ", "2026-12", 2600);
  await store.markFullAlertSent("#2PYLQGRJ", "2026-12", 9999);

  const states = await store.getClanStatesForMonth("2026-12");
  assert.equal(states.length, 1);
  assert.equal(states[0].adminMark, "started");
  assert.equal(states[0].lockedAt, 2500, "the first lock time wins");
  assert.equal(states[0].fullAlertSentAt, 2600, "the first message time wins");

  await store.lockClan("#2UVCJ890", "2026-10", 1500);
  await store.pruneClanStatesBefore("2026-11");
  assert.equal((await store.getClanStatesForMonth("2026-10")).length, 0);

  await store.removeClans(["#2PYLQGRJ"], 1002, 3000);
  assert.deepEqual(
    (await store.listClans()).map((clan) => clan.tag),
    ["#2UVCJ890"]
  );
  assert.equal((await store.getClanStatesForMonth("2026-12")).length, 0);

  const changes = await store.listRecentChanges(10);
  assert.equal(changes.length, 4);
  assert.deepEqual(changes[0], {
    id: 4,
    changedAt: 3000,
    adminUserNo: 1002,
    kind: "remove_clan",
    target: "#2PYLQGRJ",
  });
});

dbTest("texts and settings persist while text content stays out of the change log", async () => {
  await store.setText("guide", "Line 1\nLine 2", 1001, 5000, "set_text");
  await store.setText(
    "th19",
    "https://link.clashofclans.com/en?action=OpenLayout&id=TH19",
    1001,
    5100,
    "set_link"
  );
  await store.setSetting("master1_th", "19", 1001, 5200, "set_master1_th");

  // Saving the same name twice leaves one row with the newer value.
  await store.setText("guide", "Line 1\nLine 2 changed", 1001, 5300, "set_text");

  const texts = await store.listTexts();
  assert.equal(texts.length, 2);
  assert.equal(texts.find((entry) => entry.name === "guide").value, "Line 1\nLine 2 changed");
  assert.equal(await store.getSetting("master1_th"), "19");
  assert.deepEqual(await store.getAllSettings(), { master1_th: "19" });

  await store.deleteText("guide", 1002, 5400, "reset_text");
  assert.equal((await store.listTexts()).length, 1);

  const changes = await store.listRecentChanges(20);
  assert.equal(changes.some((entry) => JSON.stringify(entry).includes("Line 1")), false);
  assert.equal(changes[0].kind, "reset_text");
  assert.equal(changes[0].target, "guide");
});

dbTest("quoted SQL text is stored as plain data and no table changes", async () => {
  const hostile = "'); DROP TABLE bot.clans; --";
  await store.setText("guide", hostile, 1001, 6000, "set_text");
  const texts = await store.listTexts();
  assert.equal(texts[0].value, hostile);

  const rows = await store.query("SELECT to_regclass('bot.clans') AS name");
  assert.equal(rows[0].name, "bot.clans");
});

dbTest("a batch that fails rolls back completely", async () => {
  await assert.rejects(
    () =>
      store.batch([
        {
          sql: "INSERT INTO bot.clans (tag, name, added_by, added_at) VALUES ($1, $2, $3, $4)",
          params: ["#2PYLQGRJ", "Half Added", 1001, new Date(1000)],
        },
        { sql: "INSERT INTO bot.clans (tag, name) VALUES ($1, $2)", params: ["#2UVCJ890"] },
      ]),
    StoreUnavailableError
  );
  assert.deepEqual(await store.listClans(), []);
});

dbTest("a slow statement is stopped by the timeout instead of hanging", async () => {
  const slowStore = makeStore({ timeoutMs: 100 });
  try {
    await assert.rejects(() => slowStore.query("SELECT pg_sleep(2)"), StoreUnavailableError);
  } finally {
    await slowStore.close();
  }
});

dbTest("an unreachable database reports an outage and pins problemSince", async () => {
  let clock = 50000;
  const logs = [];
  const downStore = createStore({
    config: { DATABASE_URL: "postgres://nations_bot:pw@127.0.0.1:1/nations" },
    logger: createSilentLogger(logs),
    now: () => clock,
    timeoutMs: 400,
  });
  try {
    assert.equal(downStore.isConfigured(), true);
    assert.deepEqual(downStore.getDatabaseState(), { configured: true, ok: true, problemSince: 0 });

    await assert.rejects(() => downStore.listClans(), StoreUnavailableError);
    assert.deepEqual(downStore.getDatabaseState(), { configured: true, ok: false, problemSince: 50000 });

    clock = 60000;
    await assert.rejects(() => downStore.listClans(), StoreUnavailableError);
    assert.deepEqual(downStore.getDatabaseState(), { configured: true, ok: false, problemSince: 50000 });

    for (const entry of logs) {
      assert.equal(entry.text.includes("pw@"), false);
      assert.equal(entry.text.includes("postgres://"), false);
    }
  } finally {
    await downStore.close();
  }
});

dbTest("a rejected migration stops the bot and names the file", async () => {
  // A throwaway directory in the OS temp folder; it is intentionally left behind.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nations-migrations-"));
  const file = path.join(dir, "999_broken.sql");
  fs.writeFileSync(file, "CREATE TABLE bot.this_is_not_valid_sql (", "utf8");

  const brokenStore = makeStore({ migrationsDir: dir });
  try {
    await assert.rejects(
      () => brokenStore.initSchema(),
      (err) => {
        assert.ok(err instanceof MigrationError);
        assert.equal(err.filename, "999_broken.sql");
        assert.ok(err.message.includes("999_broken.sql"));
        return true;
      }
    );
  } finally {
    await brokenStore.close();
  }
});

test("store rejects input misuse before it reaches the database", async () => {
  const offline = createStore({
    config: { DATABASE_URL: "postgres://nations_bot:pw@127.0.0.1:1/nations" },
    logger: createSilentLogger(),
  });

  await assert.rejects(() => offline.addClans([{ tag: "BADTAG", name: "X" }], 1001, 100), TypeError);
  await assert.rejects(() => offline.setClanMarks(["#2PYLQGRJ"], "2026-13", "started", 1001), TypeError);
  await assert.rejects(() => offline.setText("guide", "bad\u0007text", 1001), TypeError);
  await assert.rejects(() => offline.addClans([{ tag: "#2ABCDEFG", name: "X" }], 0, 100), TypeError);

  const batch21 = Array.from({ length: 21 }, (_, idx) => ({
    tag: `#2PYL0${String(idx).padStart(2, "0")}`,
    name: `Clan ${idx}`,
  }));
  await assert.rejects(() => offline.addClans(batch21, 1001, 100), RangeError);

  const unconfigured = createStore({ config: {}, logger: createSilentLogger() });
  assert.equal(unconfigured.isConfigured(), false);
  assert.deepEqual(unconfigured.getDatabaseState(), { configured: false, ok: true, problemSince: 0 });
  await assert.rejects(() => unconfigured.listClans(), StoreUnavailableError);
});

dbTest("the website role gets exactly the grants in site-user.sql (negative authz, T19)", async (t) => {
  const siteUserSql = fs.readFileSync(path.resolve(__dirname, "../db/site-user.sql"), "utf8");
  const roleName = "nations_site_authz_test";
  const password = "authz-test-password";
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
      // Allowed: read settings and texts, write texts.
      await sitePool.query("SELECT name, value FROM bot.settings");
      await sitePool.query("SELECT name, value FROM bot.texts");
      await sitePool.query("INSERT INTO bot.texts (name, value, updated_by, updated_at) VALUES ('x', 'y', 1, now())");
      await sitePool.query("DELETE FROM bot.texts WHERE name = 'x'");

      // Refused: everything else.
      await assert.rejects(() => sitePool.query("SELECT * FROM bot.clans"));
      await assert.rejects(() => sitePool.query("SELECT * FROM bot.clan_state"));
      await assert.rejects(() => sitePool.query("SELECT * FROM bot.changes"));
      await assert.rejects(() => sitePool.query("SELECT * FROM bot.schema_migrations"));
      await assert.rejects(() =>
        sitePool.query("INSERT INTO bot.settings (name, value, updated_by, updated_at) VALUES ('a', 'b', 1, now())")
      );
      await assert.rejects(() => sitePool.query("CREATE TABLE bot.not_allowed (id INT)"));
    } finally {
      await sitePool.end();
    }
  } finally {
    await store.query(`DROP OWNED BY ${roleName}`);
    await store.query(`DROP ROLE IF EXISTS ${roleName}`);
  }
});

dbTest("createApp loads saved texts from Postgres and stays online when the database is down", async () => {
  class FakeSocket extends EventEmitter {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
    }
    send() {}
    close() {
      this.emit("close");
    }
  }

  await store.setText("cwlrules", "Saved DB CWL Rules", 1001, 7000, "set_text");

  const baseEnv = {
    BAND_TRANSPORT: "ws",
    AUTH_TOKEN: "secret-tok",
    BOT_USER_NO: "9999",
    CHANNEL_IDS: "C-test1",
    ADMIN_USER_NOS: "1001",
  };

  const configOk = Object.freeze({
    ...validateEnv({ ...baseEnv, DATABASE_URL: TEST_DATABASE_URL }),
    PORT: 0,
  });
  const okStore = makeStore();
  const appOk = createApp({
    loadedConfig: { config: configOk, commands: loadCommandsFile() },
    logger: createSilentLogger(),
    WebSocket: FakeSocket,
    store: okStore,
  });
  await appOk.start();
  try {
    assert.equal(appOk.texts.getText("cwlrules"), "Saved DB CWL Rules");
    const statusReplies = [];
    await appOk.router.handleMessage(
      { type: "chat", channelId: "C-test1", userNo: 1001, text: "!status", msgTid: "s1" },
      (_c, text) => statusReplies.push(text)
    );
    assert.ok(statusReplies[0].includes("Database: ok"));
  } finally {
    await appOk.stop();
  }

  const downStore = createStore({
    config: { DATABASE_URL: "postgres://nations_bot:pw@127.0.0.1:1/nations" },
    logger: createSilentLogger(),
    timeoutMs: 400,
  });
  const configDown = Object.freeze({
    ...validateEnv({ ...baseEnv, DATABASE_URL: "postgres://nations_bot:pw@127.0.0.1:1/nations" }),
    PORT: 0,
  });
  const appDown = createApp({
    loadedConfig: { config: configDown, commands: loadCommandsFile() },
    logger: createSilentLogger(),
    WebSocket: FakeSocket,
    store: downStore,
  });
  await appDown.start();
  try {
    assert.ok(appDown.texts.getText("cwlrules").includes("Rules:"));
    const statusReplies = [];
    await appDown.router.handleMessage(
      { type: "chat", channelId: "C-test1", userNo: 1001, text: "!status", msgTid: "s2" },
      (_c, text) => statusReplies.push(text)
    );
    assert.ok(statusReplies[0].includes("Database: problem since"));
  } finally {
    await appDown.stop();
  }
});
