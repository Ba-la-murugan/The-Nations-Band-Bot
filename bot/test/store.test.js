const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createStore, StoreUnavailableError, SCHEMA_STATEMENTS } = require("../src/store");
const { createApp } = require("../src/index");
const { loadCommandsFile, validateEnv } = require("../src/config");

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

// Minimal in-memory fake D1 HTTP server implementing the Cloudflare /query REST contract
// for the exact parameterized statements issued by store.js.
function createFakeD1Fetch() {
  const db = {
    schemaInitialized: false,
    clans: new Map(),
    clanState: new Map(),
    texts: new Map(),
    settings: new Map(),
    changes: [],
    nextChangeId: 1,
  };
  const requests = [];

  function runStatement(sql, params = []) {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("CREATE TABLE") || normalized.startsWith("CREATE INDEX")) {
      db.schemaInitialized = true;
      return { success: true, results: [] };
    }
    if (normalized.startsWith("INSERT INTO clans")) {
      const [tag, name, addedBy, addedAt] = params;
      if (db.clans.has(tag)) throw new Error("UNIQUE constraint failed: clans.tag");
      db.clans.set(tag, { tag, name, added_by: addedBy, added_at: addedAt });
      return { success: true, results: [] };
    }
    if (normalized.startsWith("SELECT tag, name, added_by, added_at FROM clans")) {
      const rows = Array.from(db.clans.values()).sort(
        (a, b) => a.added_at - b.added_at || a.tag.localeCompare(b.tag)
      );
      return { success: true, results: rows };
    }
    if (normalized.startsWith("DELETE FROM clan_state WHERE tag = ?")) {
      const [tag] = params;
      for (const [key, row] of db.clanState.entries()) {
        if (row.tag === tag) db.clanState.delete(key);
      }
      return { success: true, results: [] };
    }
    if (normalized.startsWith("DELETE FROM clans WHERE tag = ?")) {
      db.clans.delete(params[0]);
      return { success: true, results: [] };
    }
    if (normalized.includes("FROM clan_state WHERE cwl_month = ?")) {
      const [month] = params;
      const rows = Array.from(db.clanState.values()).filter((r) => r.cwl_month === month);
      return { success: true, results: rows };
    }
    if (normalized.startsWith("INSERT INTO clan_state (tag, cwl_month, admin_mark")) {
      const [tag, cwlMonth, mark, markedBy, markedAt] = params;
      const key = `${tag}:${cwlMonth}`;
      const prev = db.clanState.get(key) || {
        tag,
        cwl_month: cwlMonth,
        locked_at: null,
        full_alert_sent_at: null,
        admin_mark: null,
        marked_by: null,
        marked_at: null,
      };
      db.clanState.set(key, {
        ...prev,
        admin_mark: mark,
        marked_by: markedBy,
        marked_at: markedAt,
      });
      return { success: true, results: [] };
    }
    if (normalized.startsWith("INSERT INTO clan_state (tag, cwl_month, locked_at)")) {
      const [tag, cwlMonth, lockedAt] = params;
      const key = `${tag}:${cwlMonth}`;
      const prev = db.clanState.get(key) || {
        tag,
        cwl_month: cwlMonth,
        locked_at: null,
        full_alert_sent_at: null,
        admin_mark: null,
        marked_by: null,
        marked_at: null,
      };
      db.clanState.set(key, {
        ...prev,
        locked_at: prev.locked_at ?? lockedAt,
      });
      return { success: true, results: [] };
    }
    if (normalized.startsWith("INSERT INTO clan_state (tag, cwl_month, full_alert_sent_at)")) {
      const [tag, cwlMonth, sentAt] = params;
      const key = `${tag}:${cwlMonth}`;
      const prev = db.clanState.get(key) || {
        tag,
        cwl_month: cwlMonth,
        locked_at: null,
        full_alert_sent_at: null,
        admin_mark: null,
        marked_by: null,
        marked_at: null,
      };
      db.clanState.set(key, {
        ...prev,
        full_alert_sent_at: prev.full_alert_sent_at ?? sentAt,
      });
      return { success: true, results: [] };
    }
    if (normalized.startsWith("DELETE FROM clan_state WHERE cwl_month < ?")) {
      const [minMonth] = params;
      for (const [key, row] of db.clanState.entries()) {
        if (row.cwl_month < minMonth) db.clanState.delete(key);
      }
      return { success: true, results: [] };
    }
    if (normalized.startsWith("INSERT INTO texts")) {
      const [name, value, updatedBy, updatedAt] = params;
      db.texts.set(name, { name, value, updated_by: updatedBy, updated_at: updatedAt });
      return { success: true, results: [] };
    }
    if (normalized.startsWith("SELECT name, value, updated_by, updated_at FROM texts")) {
      return { success: true, results: Array.from(db.texts.values()) };
    }
    if (normalized.startsWith("DELETE FROM texts WHERE name = ?")) {
      db.texts.delete(params[0]);
      return { success: true, results: [] };
    }
    if (normalized.startsWith("INSERT INTO settings")) {
      const [name, value, updatedBy, updatedAt] = params;
      db.settings.set(name, { name, value, updated_by: updatedBy, updated_at: updatedAt });
      return { success: true, results: [] };
    }
    if (normalized.startsWith("SELECT value FROM settings WHERE name = ?")) {
      const row = db.settings.get(params[0]);
      return { success: true, results: row ? [{ value: row.value }] : [] };
    }
    if (normalized.startsWith("SELECT name, value FROM settings")) {
      return {
        success: true,
        results: Array.from(db.settings.values()).map((r) => ({ name: r.name, value: r.value })),
      };
    }
    if (normalized.startsWith("INSERT INTO changes")) {
      const [changedAt, adminUserNo, kind, target] = params;
      db.changes.push({
        id: db.nextChangeId++,
        changed_at: changedAt,
        admin_user_no: adminUserNo,
        kind,
        target,
      });
      return { success: true, results: [] };
    }
    if (normalized.startsWith("SELECT id, changed_at, admin_user_no, kind, target FROM changes")) {
      const [limit] = params;
      const rows = db.changes.slice().sort((a, b) => b.id - a.id).slice(0, limit);
      return { success: true, results: rows };
    }
    throw new Error(`Unhandled SQL in fake D1: ${normalized}`);
  }

  async function fakeFetch(url, options) {
    const parsedBody = JSON.parse(options.body);
    requests.push({ url, method: options.method, headers: options.headers, body: parsedBody });

    const statements = Array.isArray(parsedBody.batch)
      ? parsedBody.batch
      : [{ sql: parsedBody.sql, params: parsedBody.params || [] }];

    const snapshot = {
      clans: new Map(db.clans),
      clanState: new Map(db.clanState),
      texts: new Map(db.texts),
      settings: new Map(db.settings),
      changes: db.changes.slice(),
      nextChangeId: db.nextChangeId,
    };

    try {
      const result = statements.map((stmt) => runStatement(stmt.sql, stmt.params));
      return {
        ok: true,
        status: 200,
        async json() {
          return { success: true, errors: [], messages: [], result };
        },
      };
    } catch (err) {
      db.clans = snapshot.clans;
      db.clanState = snapshot.clanState;
      db.texts = snapshot.texts;
      db.settings = snapshot.settings;
      db.changes = snapshot.changes;
      db.nextChangeId = snapshot.nextChangeId;
      return {
        ok: false,
        status: 400,
        async json() {
          return { success: false, errors: [{ code: 7500, message: err.message }], result: [] };
        },
      };
    }
  }

  return { db, requests, fetch: fakeFetch };
}

const SAMPLE_CONFIG = {
  D1_API_BASE_URL: "https://api.cloudflare.com/client/v4",
  D1_ACCOUNT_ID: "acc_1234567890abcdef",
  D1_DATABASE_ID: "db_12345678-1234-1234-1234-1234567890ab",
  D1_API_TOKEN: "secret-d1-token-value",
};

test("store initializes schema, tracks clans, cascades clan_state on removal, and logs audit changes", async () => {
  const fake = createFakeD1Fetch();
  let clock = 10000;
  const store = createStore({
    config: SAMPLE_CONFIG,
    logger: createSilentLogger(),
    fetch: fake.fetch,
    now: () => clock,
  });

  assert.equal(store.isConfigured(), true);
  assert.deepEqual(store.getDatabaseState(), { configured: true, ok: true, problemSince: 0 });

  await store.initSchema();
  assert.equal(fake.db.schemaInitialized, true);
  assert.equal(SCHEMA_STATEMENTS.length, 6);

  await store.addClans(
    [
      { tag: "#2PYLQGRJ", name: "Clan\nOne" },
      { tag: "#2UVCJ890", name: "Clan Two" },
    ],
    1001,
    1000
  );
  const clans = await store.listClans();
  assert.deepEqual(clans, [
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
  assert.equal(states[0].lockedAt, 2500);
  assert.equal(states[0].fullAlertSentAt, 2600);

  await store.lockClan("#2UVCJ890", "2026-10", 1500);
  await store.pruneClanStatesBefore("2026-11");
  assert.equal((await store.getClanStatesForMonth("2026-10")).length, 0);

  await store.removeClans(["#2PYLQGRJ"], 1002, 3000);
  assert.deepEqual(
    (await store.listClans()).map((c) => c.tag),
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

test("store persists texts/links and settings while keeping text content out of changes", async () => {
  const fake = createFakeD1Fetch();
  const store = createStore({
    config: SAMPLE_CONFIG,
    logger: createSilentLogger(),
    fetch: fake.fetch,
  });

  await store.setText("guide", "Line 1\nLine 2", 1001, 5000, "set_text");
  await store.setText("th19", "https://link.clashofclans.com/en?action=OpenLayout&id=TH19", 1001, 5100, "set_link");
  await store.setSetting("master1_th", "19", 1001, 5200, "set_master1_th");

  const texts = await store.listTexts();
  assert.equal(texts.length, 2);
  assert.equal(texts.find((t) => t.name === "guide").value, "Line 1\nLine 2");
  assert.equal(await store.getSetting("master1_th"), "19");
  assert.deepEqual(await store.getAllSettings(), { master1_th: "19" });

  await store.deleteText("guide", 1002, 5300, "reset_text");
  assert.equal((await store.listTexts()).length, 1);

  const changes = await store.listRecentChanges(10);
  assert.equal(changes.some((c) => JSON.stringify(c).includes("Line 1")), false);
  assert.equal(changes[0].kind, "reset_text");
  assert.equal(changes[0].target, "guide");
});

test("store sends parameterized requests to fixed D1 endpoint and rejects SQL/input misuse", async () => {
  const fake = createFakeD1Fetch();
  const store = createStore({
    config: SAMPLE_CONFIG,
    logger: createSilentLogger(),
    fetch: fake.fetch,
  });

  await store.getSetting("master1_th");
  assert.equal(fake.requests.length, 1);
  assert.equal(
    fake.requests[0].url,
    "https://api.cloudflare.com/client/v4/accounts/acc_1234567890abcdef/d1/database/db_12345678-1234-1234-1234-1234567890ab/query"
  );
  assert.equal(fake.requests[0].headers.Authorization, "Bearer secret-d1-token-value");
  assert.deepEqual(fake.requests[0].body, {
    sql: "SELECT value FROM settings WHERE name = ?",
    params: ["master1_th"],
  });

  await assert.rejects(() => store.addClans([{ tag: "BADTAG", name: "X" }], 1001, 100), TypeError);
  await assert.rejects(() => store.setClanMarks(["#2PYLQGRJ"], "2026-13", "started", 1001), TypeError);
  await assert.rejects(() => store.setText("guide", "bad\u0007text", 1001), TypeError);
  await assert.rejects(() => store.addClans([{ tag: "#2ABCDEFG", name: "X" }], 0, 100), TypeError);
});

test("store handles unconfigured mode, HTTP/network/JSON failures, timeouts, recovery, and leaks no secrets", async () => {
  const unconfigured = createStore({ config: {}, logger: createSilentLogger() });
  assert.equal(unconfigured.isConfigured(), false);
  assert.deepEqual(unconfigured.getDatabaseState(), { configured: false, ok: true, problemSince: 0 });
  await assert.rejects(() => unconfigured.listClans(), StoreUnavailableError);

  let clock = 50000;
  let mode = "http500";
  const logs = [];
  const store = createStore({
    config: SAMPLE_CONFIG,
    logger: createSilentLogger(logs),
    now: () => clock,
    timeoutMs: 25,
    fetch: async (_url, opts) => {
      if (mode === "http500") {
        return { ok: false, status: 500, async json() { return {}; } };
      }
      if (mode === "badJson") {
        return { ok: true, status: 200, async json() { throw new SyntaxError("bad"); } };
      }
      if (mode === "cfFail") {
        return {
          ok: true,
          status: 200,
          async json() {
            return { success: false, errors: [{ code: 9001, message: "token secret-d1-token-value invalid" }] };
          },
        };
      }
      if (mode === "timeout") {
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { success: true, errors: [], result: [{ success: true, results: [] }] };
        },
      };
    },
  });

  await assert.rejects(() => store.listClans(), (err) => {
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(err.message.includes(SAMPLE_CONFIG.D1_API_TOKEN), false);
    assert.equal(err.message.includes(SAMPLE_CONFIG.D1_ACCOUNT_ID), false);
    assert.equal(err.message.includes(SAMPLE_CONFIG.D1_DATABASE_ID), false);
    return true;
  });
  assert.deepEqual(store.getDatabaseState(), { configured: true, ok: false, problemSince: 50000 });

  clock = 60000;
  for (const nextMode of ["badJson", "cfFail", "timeout"]) {
    mode = nextMode;
    await assert.rejects(() => store.listClans(), StoreUnavailableError);
    // problemSince stays pinned to the first failure until recovery.
    assert.deepEqual(store.getDatabaseState(), { configured: true, ok: false, problemSince: 50000 });
  }

  for (const entry of logs) {
    assert.equal(entry.text.includes(SAMPLE_CONFIG.D1_API_TOKEN), false);
    assert.equal(entry.text.includes(SAMPLE_CONFIG.D1_ACCOUNT_ID), false);
    assert.equal(entry.text.includes(SAMPLE_CONFIG.D1_DATABASE_ID), false);
  }

  // Recovery resets ok and problemSince.
  mode = "ok";
  assert.deepEqual(await store.listClans(), []);
  assert.deepEqual(store.getDatabaseState(), { configured: true, ok: true, problemSince: 0 });
});

test("createApp boots and loads saved texts from store, and stays online with defaults when D1 is down", async () => {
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

  const fake = createFakeD1Fetch();
  fake.db.texts.set("guide", {
    name: "guide",
    value: "Saved DB Guide",
    updated_by: 1001,
    updated_at: 1000,
  });

  const configOk = Object.freeze({
    ...validateEnv({
      AUTH_TOKEN: "secret-tok",
      BOT_USER_NO: "9999",
      CHANNEL_IDS: "C-test1",
      ADMIN_USER_NOS: "1001",
      D1_ACCOUNT_ID: SAMPLE_CONFIG.D1_ACCOUNT_ID,
      D1_DATABASE_ID: SAMPLE_CONFIG.D1_DATABASE_ID,
      D1_API_TOKEN: SAMPLE_CONFIG.D1_API_TOKEN,
    }),
    PORT: 0,
  });

  const appOk = createApp({
    loadedConfig: { config: configOk, commands: loadCommandsFile() },
    logger: createSilentLogger(),
    WebSocket: FakeSocket,
    fetch: fake.fetch,
  });
  await appOk.start();
  try {
    assert.equal(appOk.texts.getText("guide"), "Saved DB Guide");
    const statusReplies = [];
    await appOk.router.handleMessage(
      { type: "chat", channelId: "C-test1", userNo: 1001, text: "!status", msgTid: "s1" },
      (_c, text) => statusReplies.push(text)
    );
    assert.ok(statusReplies[0].includes("Database: ok"));
  } finally {
    await appOk.stop();
  }

  // Outage scenario: D1 is unreachable at startup -> bot still boots with commands.json defaults and !status reports problem.
  const appDown = createApp({
    loadedConfig: { config: configOk, commands: loadCommandsFile() },
    logger: createSilentLogger(),
    WebSocket: FakeSocket,
    fetch: async () => {
      throw new Error("network down");
    },
  });
  await appDown.start();
  try {
    assert.ok(appDown.texts.getText("guide").includes("The Nations Guide:"));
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

test("store rejects addClans batches exceeding MAX_CLANS=20 before sending any query", async () => {
  const fake = createFakeD1Fetch();
  const store = createStore({
    config: SAMPLE_CONFIG,
    logger: createSilentLogger(),
    fetch: fake.fetch,
    now: () => 10000,
  });

  const batch21 = Array.from({ length: 21 }, (_, idx) => ({
    tag: `#2PYL0${String(idx).padStart(2, "0")}`,
    name: `Clan ${idx}`,
  }));

  await assert.rejects(() => store.addClans(batch21, 1001), RangeError);
  assert.equal(fake.requests.length, 0);
});
