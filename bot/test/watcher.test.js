const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createWatcher } = require("../src/cwl/watcher");
const { createClansHandler } = require("../src/cwl/clans");
const { evaluateBasicClanState } = require("../src/cwl/rules");
const { StoreUnavailableError } = require("../src/store");
const { ClashApiError } = require("../src/clash");
const { createApp } = require("../src/index");
const { loadCommandsFile, validateEnv } = require("../src/config");

const LEAGUE_SPOTS = loadCommandsFile().leagueSpots;

function silentLogger() {
  return {
    setLevel() {},
    setSecrets() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function makeMembers(count, th = 18, role = "member") {
  return Array.from({ length: count }, (_, idx) => ({
    tag: `#9PYL${idx}`,
    name: `Player ${idx}`,
    role,
    townHallLevel: th,
  }));
}

test("evaluateBasicClanState handles Open, Full, Not open yet, and missing data", () => {
  assert.equal(evaluateBasicClanState(null, null), "no data right now");
  assert.equal(evaluateBasicClanState({ type: "open" }, { isFull: true }), "Full");
  assert.equal(evaluateBasicClanState({ type: "closed" }, { isFull: false }), "Not open yet");
  assert.equal(evaluateBasicClanState({ type: "inviteOnly" }, { isFull: false }), "Not open yet");
  assert.equal(evaluateBasicClanState({ type: "open" }, { isFull: false }), "Open");
});

test("watcher refreshes clans, keeps older data on failure, prunes removed clans, and skips DB outages", async () => {
  let clock = 10000;
  let dbDown = false;
  let listed = [
    { tag: "#2PYLQGRJ", name: "Clan A", addedBy: 1001, addedAt: 100 },
    { tag: "#2UVCJ890", name: "Clan B", addedBy: 1001, addedAt: 200 },
  ];
  let failSecond = false;

  const store = {
    isConfigured: () => true,
    async listClans() {
      if (dbDown) throw new StoreUnavailableError();
      return listed;
    },
  };

  const clash = {
    isConfigured: () => true,
    async getClan(tag) {
      if (tag === "#2UVCJ890" && failSecond) {
        throw new ClashApiError("proxy error");
      }
      return {
        tag,
        name: tag === "#2PYLQGRJ" ? "Clan A" : "Clan B",
        type: "open",
        warLeague: "Master League I",
        members: makeMembers(5, 18),
      };
    },
  };

  const watcher = createWatcher({
    store,
    clash,
    logger: silentLogger(),
    now: () => clock,
  });

  await watcher.refreshOnce();
  assert.equal(watcher.getCachedClan("#2PYLQGRJ").fetchedAt, 10000);
  assert.equal(watcher.getCachedClan("#2UVCJ890").fetchedAt, 10000);
  assert.deepEqual(watcher.getGameDataOldestAt(), { configured: true, oldestAt: 10000 });

  // Failed read for Clan B keeps older 10000 timestamp while Clan A updates to 20000
  clock = 20000;
  failSecond = true;
  await watcher.refreshOnce();
  assert.equal(watcher.getCachedClan("#2PYLQGRJ").fetchedAt, 20000);
  assert.equal(watcher.getCachedClan("#2UVCJ890").fetchedAt, 10000);
  assert.deepEqual(watcher.getGameDataOldestAt(), { configured: true, oldestAt: 10000 });

  // DB outage skips without crashing or wiping cached data
  dbDown = true;
  await watcher.refreshOnce();
  assert.equal(watcher.getCachedClan("#2PYLQGRJ").fetchedAt, 20000);

  // Removing a clan prunes its cache entry on next refresh
  dbDown = false;
  listed = [{ tag: "#2PYLQGRJ", name: "Clan A", addedBy: 1001, addedAt: 100 }];
  await watcher.refreshOnce();
  assert.equal(watcher.getCachedClan("#2UVCJ890"), null);
});

test("!cwlclans orders by league, enforces link-only-for-Open, sanitizes names, shows stale age, and never calls clash", async () => {
  const baseTime = Date.UTC(2026, 11, 2, 6, 0, 0);
  let clock = baseTime + 2 * 60 * 1000;
  let dbDown = false;
  let listed = [];
  let clashCalls = 0;

  const cachedMap = new Map([
    [
      "#2PYLQGRJ",
      {
        fetchedAt: baseTime,
        clan: {
          tag: "#2PYLQGRJ",
          name: "Very Long Clan Name\nWith Injection That Exceeds Forty Characters",
          type: "open",
          warLeague: "Master League I",
          members: makeMembers(10, 18),
        },
      },
    ],
    [
      "#2UVCJ890",
      {
        fetchedAt: baseTime + 60000,
        clan: {
          tag: "#2UVCJ890",
          name: "Clan Full",
          type: "open",
          warLeague: "Master League I",
          members: makeMembers(15, 18),
        },
      },
    ],
    [
      "#8PQLY029",
      {
        fetchedAt: baseTime + 60000,
        clan: {
          tag: "#8PQLY029",
          name: "Clan Closed",
          type: "closed",
          warLeague: "Master League II",
          members: makeMembers(4, 15),
        },
      },
    ],
  ]);

  const store = {
    isConfigured: () => true,
    async listClans() {
      if (dbDown) throw new StoreUnavailableError();
      return listed;
    },
    async getSetting() {
      return null;
    },
  };

  const clash = {
    async getClan() {
      clashCalls++;
      throw new Error("must never be called by !cwlclans");
    },
  };

  const handler = createClansHandler({
    store,
    clash,
    logger: silentLogger(),
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
    getCachedClan: (tag) => cachedMap.get(tag) || null,
  });

  // Empty list
  assert.equal(await handler.handleCwlClans(), "No CWL clans are listed yet.");

  // DB down
  dbDown = true;
  assert.equal(await handler.handleCwlClans(), "The clan list is not available right now.");
  dbDown = false;

  // Populated list: M2 added before M1 to verify Master 1 sorts first; plus a clan without cached data
  listed = [
    { tag: "#8PQLY029", name: "Clan Closed", addedBy: 1001, addedAt: 100 },
    { tag: "#2PYLQGRJ", name: "Clan Open", addedBy: 1001, addedAt: 200 },
    { tag: "#2UVCJ890", name: "Clan Full", addedBy: 1001, addedAt: 300 },
    { tag: "#9PQLY029", name: "Clan Missing", addedBy: 1001, addedAt: 400 },
  ];

  const freshReply = await handler.handleCwlClans();
  assert.equal(clashCalls, 0);
  const lines = freshReply.split("\n");
  assert.equal(lines[0], "Nations CWL clans:");
  assert.equal(
    lines[1],
    "1. Very Long Clan Name With Injection That (Master 1): Open, 10/15 filled, 5 spots open"
  );
  assert.equal(lines[2], "https://link.clashofclans.com/en?action=OpenClanProfile&tag=2PYLQGRJ");
  assert.equal(lines[3], "2. Clan Full (Master 1): Full");
  assert.equal(lines[4], "3. Clan Closed (Master 2): Not open yet");
  assert.equal(lines[5], "4. Clan Missing: no data right now");
  assert.equal(freshReply.includes("Data from"), false);
  assert.equal(freshReply.includes("2UVCJ890"), false);

  // Older than 5 minutes appends "Data from <time> IST"
  clock = baseTime + 6 * 60 * 1000;
  const staleReply = await handler.handleCwlClans();
  assert.ok(staleReply.endsWith("Data from 2026-12-02 11:30:00 IST"));
});

test("createApp wires !cwlclans and watcher timer lifecycle cleanly", async () => {
  class FakeSocket extends EventEmitter {
    static OPEN = 1;
    send() {}
    close() {}
  }

  const fakeStore = {
    isConfigured: () => true,
    getDatabaseState: () => ({ configured: true, ok: true, problemSince: 0 }),
    async initSchema() {},
    async listTexts() { return []; },
    async listClans() {
      return [{ tag: "#2PYLQGRJ", name: "Alpha", addedBy: 1001, addedAt: 100 }];
    },
    async getSetting() { return null; },
  };
  const fakeClash = {
    isConfigured: () => true,
    async getClan(tag) {
      return {
        tag,
        name: "Alpha",
        type: "open",
        warLeague: "Master League I",
        members: makeMembers(12, 18),
      };
    },
  };

  const config = Object.freeze({
    ...validateEnv({
      AUTH_TOKEN: "secret-tok",
      BOT_USER_NO: "9999",
      CHANNEL_IDS: "C-test1",
      ADMIN_USER_NOS: "1001",
    }),
    PORT: 0,
  });

  const app = createApp({
    loadedConfig: { config, commands: loadCommandsFile() },
    logger: silentLogger(),
    WebSocket: FakeSocket,
    store: fakeStore,
    clash: fakeClash,
  });

  await app.start();
  // Wait a microtask tick for the initial non-blocking refreshOnce in watcher.start()
  await new Promise((r) => setImmediate(r));
  try {
    const replies = [];
    await app.router.handleMessage(
      { type: "chat", channelId: "C-test1", userNo: 2002, text: "!cwlclans", msgTid: "c1" },
      (_c, text) => replies.push(text)
    );
    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes("1. Alpha (Master 1): Open, 12/15 filled, 3 spots open"));
  } finally {
    await app.stop();
  }
});
