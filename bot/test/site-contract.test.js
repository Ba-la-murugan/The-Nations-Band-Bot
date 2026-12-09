const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

const { createTexts, isValidCustomCommandEntry } = require("../src/texts");
const { createRouter, COMMAND_SPECS } = require("../src/router");
const { createPermissions } = require("../src/permissions");
const { createWatcher } = require("../src/cwl/watcher");
const { createStore } = require("../src/store");
const { createApp } = require("../src/index");
const { loadConfig } = require("../src/config");

const TEST_DB_URL = process.env.TEST_DATABASE_URL || "";
const SITE_USER_SQL = fs.readFileSync(path.resolve(__dirname, "../db/site-user.sql"), "utf8");
const ROLE_TEST_LOCK_ID = 7357001;

const silentLogger = {
  setLevel() {},
  setSecrets() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const sampleCommands = {
  responses: {
    help: ["Help line 1", "Help line 2"],
    cwl: "CWL info",
    clans: "Clans info",
    guide: "Guide info",
    bonus: "Bonus info",
    fwa: "FWA info",
    linksHeader: "Base links:",
    thListFormat: "TH{level}",
    thSingleFormat: "TH{level}: {link}",
    invalidTh: "Valid: {range}",
    unknownCommand: "Unknown: {cmd}",
    unavailableCommand: "Unavailable",
  },
  baseLinks: {
    18: "https://link.clashofclans.com/en?action=OpenLayout&id=TH18",
    17: "https://link.clashofclans.com/en?action=OpenLayout&id=TH17",
  },
  leagueSpots: {
    "Master League I": 30,
    "Crystal League I": 30,
    Unranked: 15,
  },
};

test("texts.getDefaultEntries exports editable texts and base links, and loadSavedOverrides replaces removed keys", () => {
  const texts = createTexts(sampleCommands, { logger: silentLogger });
  const defaults = texts.getDefaultEntries();
  const names = defaults.map((d) => d.name);

  assert.ok(names.includes("help"));
  assert.ok(names.includes("cwl"));
  assert.ok(names.includes("th18"));
  assert.ok(names.includes("th17"));
  assert.equal(defaults.find((d) => d.name === "help").value, "Help line 1\nHelp line 2");

  texts.loadSavedOverrides([{ name: "cwl", value: "Custom CWL" }], { replace: true });
  assert.equal(texts.getText("cwl"), "Custom CWL");

  // Website deletes the override -> replace: true restores default.
  texts.loadSavedOverrides([], { replace: true });
  assert.equal(texts.getText("cwl"), "CWL info");
});

test("custom commands validate strictly, route through router, and never shadow built-ins", async () => {
  assert.equal(isValidCustomCommandEntry("discord", "Join our Discord!"), true);
  assert.equal(isValidCustomCommandEntry("bad-name", "Nope"), false);
  assert.equal(isValidCustomCommandEntry("ok_name", ""), false);
  assert.equal(isValidCustomCommandEntry("ok_name", "a".repeat(2001)), false);
  assert.equal(isValidCustomCommandEntry("ok_name", "bad\u0007bell"), false);

  const texts = createTexts(sampleCommands, { logger: silentLogger });
  const loaded = texts.loadCustomCommands(
    [
      { name: "discord", value: "Join https://discord.gg/example" },
      { name: "help", value: "Attempted shadow" },
      { name: "INVALID!", value: "Ignored" },
    ],
    { replace: true }
  );
  assert.equal(loaded, 2);

  const router = createRouter({
    botUserNo: 1,
    permissions: createPermissions([99]),
    texts,
    logger: silentLogger,
  });

  const sent = [];
  const sendFn = (_ch, text) => sent.push(text);

  // Custom command works
  await router.handleMessage({ type: "chat", channelId: "c1", userNo: 42, text: "!discord" }, sendFn);
  assert.equal(sent.pop(), "Join https://discord.gg/example");

  // Built-in command takes precedence over custom command with same name
  await router.handleMessage({ type: "chat", channelId: "c1", userNo: 42, text: "!help" }, sendFn);
  assert.equal(sent.pop(), "Help line 1\nHelp line 2");

  // Removing custom command via replace: true makes it unknown again
  texts.loadCustomCommands([], { replace: true });
  await router.handleMessage({ type: "chat", channelId: "c1", userNo: 42, text: "!discord" }, sendFn);
  assert.equal(sent.pop(), "Unknown: !discord");
});

test("watcher writes evaluated CWL board snapshot and clears board when clan list is empty", async () => {
  const boardWrites = [];
  let clans = [{ tag: "#2PP", name: "Nations One" }];
  const store = {
    isConfigured: () => true,
    listClans: async () => clans,
    getClanStatesForMonth: async () => [],
    getSetting: async () => "18",
    listClanSpotOverrides: async () => ({ "#2PP": 20 }),
    replaceBoard: async (entries, ts) => {
      boardWrites.push({ entries, ts });
    },
  };
  const clash = {
    isConfigured: () => true,
    getClan: async () => ({
      tag: "#2PP",
      name: "Nations One",
      description: "CWL open",
      warLeague: "Master League I",
      members: [
        { role: "leader", townHallLevel: 18 },
        { role: "member", townHallLevel: 18 },
      ],
    }),
    getCwlGroup: async () => null,
  };

  const watcher = createWatcher({
    store,
    clash,
    logger: silentLogger,
    now: () => Date.UTC(2026, 11, 1, 12, 0, 0),
    leagueSpots: sampleCommands.leagueSpots,
  });

  await watcher.refreshOnce();
  assert.equal(boardWrites.length, 1);
  assert.equal(boardWrites[0].entries.length, 1);
  assert.equal(boardWrites[0].entries[0].tag, "#2PP");
  assert.equal(boardWrites[0].entries[0].filled, 1);
  assert.equal(boardWrites[0].entries[0].spots, 20);
  assert.equal(boardWrites[0].entries[0].state, "Open");

  // Empty clan list clears the board
  clans = [];
  await watcher.refreshOnce();
  assert.equal(boardWrites.length, 2);
  assert.deepEqual(boardWrites[1].entries, []);
});

test("createApp syncs site_contract, text_defaults, command_names on startup and refreshes texts/commands periodically", async () => {
  const calls = [];
  let savedTexts = [{ name: "cwl", value: "Initial CWL" }];
  let savedCommands = [{ name: "discord", value: "Initial Discord" }];
  let scheduledRefreshFn = null;

  const store = {
    isConfigured: () => true,
    getDatabaseState: () => ({ configured: true, ok: true, problemSince: 0 }),
    initSchema: async () => calls.push("initSchema"),
    setSystemSetting: async (name, value) => calls.push(`setting:${name}=${value}`),
    syncTextDefaults: async (entries) => calls.push(`textDefaults:${entries.length}`),
    syncCommandNames: async (specs) => calls.push(`commandNames:${specs.length}`),
    listTexts: async () => savedTexts,
    listCommands: async () => savedCommands,
    close: async () => {},
  };

  const loadedConfig = loadConfig({
    env: {
      BAND_TRANSPORT: "ws",
      BOT_USER_NO: "1",
      ADMIN_USER_NOS: "99",
      CHANNEL_IDS: "C-test123",
      AUTH_TOKEN: "tok",
      PORT: "18089",
    },
  });

  const app = createApp({
    loadedConfig,
    logger: silentLogger,
    store,
    createConnection: () => ({
      transportName: "ws",
      connect: async () => {},
      close() {},
      send() {},
      onChat() {},
      getChannelStates: () => [],
      getLastLoginFailure: () => null,
      getLastIncomingAt: () => 0,
      hasSentMsgTid: () => false,
    }),
    watcher: { start() {}, stop() {}, getCachedClan: () => null, getGameDataOldestAt: () => ({ configured: false, oldestAt: 0 }) },
    heartbeat: { start() {}, stop() {} },
    setInterval: (fn) => {
      scheduledRefreshFn = fn;
      return { unref() {} };
    },
    clearInterval: () => {
      scheduledRefreshFn = null;
    },
  });

  await app.start();
  try {
    assert.ok(calls.includes("initSchema"));
    assert.ok(calls.includes("setting:site_contract=1"));
    assert.ok(calls.some((c) => c.startsWith("textDefaults:")));
    assert.ok(calls.includes(`commandNames:${COMMAND_SPECS.length}`));
    assert.equal(app.texts.getText("cwl"), "Initial CWL");
    assert.equal(app.texts.getCustomCommand("discord"), "Initial Discord");

    // Simulate website editing texts and commands, then 60s refresh firing
    savedTexts = [];
    savedCommands = [{ name: "rules", value: "Be kind" }];
    assert.equal(typeof scheduledRefreshFn, "function");
    scheduledRefreshFn();
    await new Promise((r) => setTimeout(r, 20));

    assert.notEqual(app.texts.getText("cwl"), "Initial CWL");
    assert.equal(app.texts.getCustomCommand("discord"), null);
    assert.equal(app.texts.getCustomCommand("rules"), "Be kind");
  } finally {
    await app.stop();
  }
});

test(
  "site-user.sql grants least-privilege access for B1-B5 and blocks forbidden tables/writes (negative authz)",
  { skip: !TEST_DB_URL },
  async () => {
    const adminPool = new Pool({ connectionString: TEST_DB_URL });
    const lockClient = await adminPool.connect();
    await lockClient.query("SELECT pg_advisory_lock($1)", [ROLE_TEST_LOCK_ID]);

    const store = createStore({ config: { DATABASE_URL: TEST_DB_URL }, logger: silentLogger });
    try {
      await store.initSchema();
      const roleName = "nations_site_contract_test";
      const password = "site-contract-test-only";
      await lockClient.query(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roleName}') THEN CREATE ROLE ${roleName} LOGIN PASSWORD '${password}'; ELSE ALTER ROLE ${roleName} WITH LOGIN PASSWORD '${password}'; END IF; END $$;`
      );
      await lockClient.query(SITE_USER_SQL.replaceAll("nations_site", roleName));

      const siteUrl = new URL(TEST_DB_URL);
      siteUrl.username = roleName;
      siteUrl.password = password;
      const sitePool = new Pool({ connectionString: siteUrl.toString() });

      try {
        // Allowed reads on all 7 website-facing tables
        for (const tbl of [
          "settings",
          "texts",
          "board",
          "text_defaults",
          "command_names",
          "commands",
          "clan_spot_overrides",
        ]) {
          await sitePool.query(`SELECT count(*) FROM bot.${tbl}`);
        }

        // Allowed write on bot.texts omitting updated_by (defaults to 0) with text updated_by_actor
        await sitePool.query(
          "INSERT INTO bot.texts (name, value, updated_by_actor, updated_at) VALUES ('cwl', 'Site edit', 'leader_abc', now()) ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_by_actor = EXCLUDED.updated_by_actor, updated_at = EXCLUDED.updated_at"
        );
        await sitePool.query("DELETE FROM bot.texts WHERE name = 'cwl'");

        // Allowed write/delete on bot.commands
        await sitePool.query(
          "INSERT INTO bot.commands (name, value, updated_by, updated_at) VALUES ('site_test_cmd', 'Hello from site', 'leader_abc', now()) ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value"
        );
        await sitePool.query("DELETE FROM bot.commands WHERE name = 'site_test_cmd'");

        // Allowed write/update/delete on bot.clan_spot_overrides + CHECK constraint enforcement
        await sitePool.query(
          "INSERT INTO bot.clan_spot_overrides (tag, spots, updated_by, updated_at) VALUES ('#2PYLQGRJ', 25, 'leader_abc', now()) ON CONFLICT (tag) DO UPDATE SET spots = EXCLUDED.spots"
        );
        const overrides = await store.listClanSpotOverrides();
        assert.equal(overrides["#2PYLQGRJ"], 25);
        await assert.rejects(
          () =>
            sitePool.query(
              "INSERT INTO bot.clan_spot_overrides (tag, spots, updated_by, updated_at) VALUES ('#2PYLQGRJ', 0, 'leader_abc', now()) ON CONFLICT (tag) DO UPDATE SET spots = EXCLUDED.spots"
            ),
          /check constraint/i
        );
        await assert.rejects(
          () =>
            sitePool.query(
              "INSERT INTO bot.clan_spot_overrides (tag, spots, updated_by, updated_at) VALUES ('#2PYLQGRJ', 51, 'leader_abc', now()) ON CONFLICT (tag) DO UPDATE SET spots = EXCLUDED.spots"
            ),
          /check constraint/i
        );
        await assert.rejects(
          () =>
            sitePool.query(
              "INSERT INTO bot.clan_spot_overrides (tag, spots, updated_by, updated_at) VALUES ('BADTAG', 20, 'leader_abc', now())"
            ),
          /check constraint/i
        );
        await sitePool.query("DELETE FROM bot.clan_spot_overrides WHERE tag = '#2PYLQGRJ'");

        // Negative authz: forbidden writes on read-only website tables
        await assert.rejects(
          () =>
            sitePool.query(
              "INSERT INTO bot.board (tag, name, league, filled, spots, state, cwl_month, sort_order, checked_at) VALUES ('#2PP', 'X', 'M1', 1, 15, 'Open', '2026-12', 0, now())"
            ),
          /permission denied/i
        );
        await assert.rejects(
          () => sitePool.query("INSERT INTO bot.text_defaults (name, value, synced_at) VALUES ('x', 'y', now())"),
          /permission denied/i
        );
        await assert.rejects(
          () =>
            sitePool.query(
              "INSERT INTO bot.command_names (name, aliases, access, description, synced_at) VALUES ('x', '', 'public', 'd', now())"
            ),
          /permission denied/i
        );
        await assert.rejects(
          () => sitePool.query("INSERT INTO bot.settings (name, value, updated_by, updated_at) VALUES ('x', 'y', 0, now())"),
          /permission denied/i
        );

        // Negative authz: forbidden reads on private bot tables
        for (const tbl of ["clans", "clan_state", "changes", "schema_migrations", "band_session", "admins"]) {
          await assert.rejects(() => sitePool.query(`SELECT 1 FROM bot.${tbl} LIMIT 1`), /permission denied/i);
        }

        // Bot store round-trip on bot.admins: addAdmin, idempotent duplicate, listAdmins, audit log, CHECK constraint
        await store.addAdmin(555001, 1001, Date.UTC(2026, 11, 9, 12, 0, 0));
        await store.addAdmin(555001, 1001, Date.UTC(2026, 11, 9, 12, 1, 0));
        const admins = await store.listAdmins();
        assert.ok(admins.includes(555001));
        const auditRows = await store.query(
          "SELECT kind, target FROM bot.changes WHERE kind = 'add_admin' AND target = '555001'"
        );
        assert.ok(auditRows.length >= 1);
        await assert.rejects(
          () =>
            lockClient.query(
              "INSERT INTO bot.admins (user_no, added_by, added_at) VALUES (0, 1001, now())"
            ),
          /check constraint/i
        );
        await lockClient.query("DELETE FROM bot.admins WHERE user_no = 555001");
      } finally {
        await sitePool.end();
      }
    } finally {
      await store.close();
      await lockClient.query("SELECT pg_advisory_unlock($1)", [ROLE_TEST_LOCK_ID]);
      lockClient.release();
      await adminPool.end();
    }
  }
);
