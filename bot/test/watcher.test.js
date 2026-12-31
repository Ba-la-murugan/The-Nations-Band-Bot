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
  let failGroupFirst = false;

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
    async getCwlGroup(tag) {
      if (tag === "#2PYLQGRJ") {
        if (failGroupFirst) {
          throw new ClashApiError("proxy error");
        }
        return { state: "inWar", season: "2026-12" };
      }
      return null;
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
  assert.deepEqual(watcher.getCachedClan("#2PYLQGRJ").cwlGroup, { state: "inWar", season: "2026-12" });
  assert.equal(watcher.getCachedClan("#2UVCJ890").fetchedAt, 10000);
  assert.equal(watcher.getCachedClan("#2UVCJ890").cwlGroup, null);
  assert.deepEqual(watcher.getGameDataOldestAt(), { configured: true, oldestAt: 10000 });

  // Failed read for Clan B or failed CWL group read for Clan A keeps older data
  clock = 20000;
  failSecond = true;
  failGroupFirst = true;
  await watcher.refreshOnce();
  assert.equal(watcher.getCachedClan("#2PYLQGRJ").fetchedAt, 10000);
  assert.deepEqual(watcher.getCachedClan("#2PYLQGRJ").cwlGroup, { state: "inWar", season: "2026-12" });
  assert.equal(watcher.getCachedClan("#2UVCJ890").fetchedAt, 10000);
  assert.deepEqual(watcher.getGameDataOldestAt(), { configured: true, oldestAt: 10000 });

  // Recovering CWL group on Clan A updates fetchedAt to 30000
  clock = 30000;
  failGroupFirst = false;
  await watcher.refreshOnce();
  assert.equal(watcher.getCachedClan("#2PYLQGRJ").fetchedAt, 30000);

  // DB outage skips without crashing or wiping cached data
  dbDown = true;
  await watcher.refreshOnce();
  assert.equal(watcher.getCachedClan("#2PYLQGRJ").fetchedAt, 30000);

  // Removing a clan prunes its cache entry on next refresh
  dbDown = false;
  listed = [{ tag: "#2PYLQGRJ", name: "Clan A", addedBy: 1001, addedAt: 100 }];
  await watcher.refreshOnce();
  assert.equal(watcher.getCachedClan("#2UVCJ890"), null);
});

test("!cwlclans orders by league, enforces link-only-for-Open, renders CWL game states, and never calls clash", async () => {
  const baseTime = Date.UTC(2026, 11, 2, 6, 0, 0); // CWL month = "2026-12"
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
        cwlGroup: { state: "inWar", season: "2026-11" }, // stale previous month ignored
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
          members: makeMembers(30, 18),
        },
        cwlGroup: null,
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
        cwlGroup: null,
      },
    ],
    [
      "#9PYLQGRJ",
      {
        fetchedAt: baseTime + 60000,
        clan: {
          tag: "#9PYLQGRJ",
          name: "Clan Started",
          type: "open",
          warLeague: "Master League II",
          members: makeMembers(4, 15),
        },
        cwlGroup: { state: "inWar", season: "2026-12" },
      },
    ],
    [
      "#9UVCJ890",
      {
        fetchedAt: baseTime + 60000,
        clan: {
          tag: "#9UVCJ890",
          name: "Clan Finished",
          type: "closed",
          warLeague: "Master League III",
          members: makeMembers(4, 15),
        },
        cwlGroup: { state: "ended", season: "2026-12" },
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
    { tag: "#9PYLQGRJ", name: "Clan Started", addedBy: 1001, addedAt: 350 },
    { tag: "#9UVCJ890", name: "Clan Finished", addedBy: 1001, addedAt: 375 },
    { tag: "#9PQLY029", name: "Clan Missing", addedBy: 1001, addedAt: 400 },
  ];

  const freshReply = await handler.handleCwlClans();
  assert.equal(clashCalls, 0);
  const lines = freshReply.split("\n");
  assert.equal(lines[0], "Nations CWL clans:");
  assert.equal(
    lines[1],
    "1. Very Long Clan Name With Injection That (Master 1): Open, 10/30 filled, 20 spots open"
  );
  assert.equal(lines[2], "https://link.clashofclans.com/en?action=OpenClanProfile&tag=2PYLQGRJ");
  assert.equal(lines[3], "");
  assert.equal(lines[4], "2. Clan Full (Master 1): Full");
  assert.equal(lines[5], "");
  assert.equal(lines[6], "3. Clan Closed (Master 2): Not open yet");
  assert.equal(lines[8], "4. Clan Started (Master 2): CWL started. Join only for your attacks.");
  assert.equal(lines[10], "5. Clan Finished (Master 3): CWL finished");
  assert.equal(lines[12], "6. Clan Missing: no data right now");
  assert.equal(freshReply.includes("Data from"), false);
  assert.equal(freshReply.includes("2UVCJ890"), false);
  assert.equal(freshReply.includes("9PYLQGRJ"), false);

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
      BAND_TRANSPORT: "ws",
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
    assert.ok(replies[0].includes("1. Alpha (Master 1): Open, 12/30 filled, 18 spots open"));
  } finally {
    await app.stop();
  }
});

test("watcher locks full clans idempotently across restarts and expires locks after CWL month rolls over", async () => {
  let clock = Date.UTC(2026, 9, 31, 14, 0, 0); // CWL month = "2026-11"
  let lockCalls = 0;
  let memberCount = 15;
  const prunedCutoffs = [];
  const stateRows = new Map(); // `${tag}:${cwlMonth}` -> row

  const sharedStore = {
    isConfigured: () => true,
    async listClans() {
      return [{ tag: "#2PYLQGRJ", name: "Clan Lock", addedBy: 1001, addedAt: 100 }];
    },
    async getSetting() {
      return null;
    },
    async getClanStatesForMonth(cwlMonth) {
      return Array.from(stateRows.values()).filter((r) => r.cwlMonth === cwlMonth);
    },
    async lockClan(tag, cwlMonth, nowMs) {
      lockCalls++;
      const key = `${tag}:${cwlMonth}`;
      if (!stateRows.has(key)) {
        stateRows.set(key, {
          tag,
          cwlMonth,
          lockedAt: nowMs,
          fullAlertSentAt: null,
          adminMark: null,
          markedBy: null,
          markedAt: null,
        });
      }
    },
    async pruneClanStatesBefore(cutoffMonth) {
      prunedCutoffs.push(cutoffMonth);
      for (const [key, row] of stateRows.entries()) {
        if (row.cwlMonth < cutoffMonth) {
          stateRows.delete(key);
        }
      }
    },
  };

  const clash = {
    isConfigured: () => true,
    async getClan(tag) {
      return {
        tag,
        name: "Clan Lock",
        type: "open",
        warLeague: "Unranked",
        members: makeMembers(memberCount, 18),
      };
    },
    async getCwlGroup() {
      return null;
    },
  };

  // First process: clan fills to 15/15 on Oct 31 -> locked once for 2026-11
  const watcher1 = createWatcher({
    store: sharedStore,
    clash,
    logger: silentLogger(),
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
  });
  await watcher1.refreshOnce();
  await watcher1.refreshOnce();
  assert.equal(lockCalls, 1);

  // Restart simulation with a fresh watcher + clans handler on the same store, 12 members leave (3/15 left)
  clock = Date.UTC(2026, 10, 5, 10, 0, 0); // Nov 5 -> still "2026-11"
  memberCount = 3;
  const watcher2 = createWatcher({
    store: sharedStore,
    clash,
    logger: silentLogger(),
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
  });
  await watcher2.refreshOnce();
  assert.equal(lockCalls, 1);

  const clansHandler2 = createClansHandler({
    store: sharedStore,
    clash,
    logger: silentLogger(),
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
    getCachedClan: watcher2.getCachedClan,
  });
  const replyNov5 = await clansHandler2.handleCwlClans();
  assert.ok(replyNov5.includes("1. Clan Lock (Unranked): Full"));
  assert.equal(replyNov5.includes("OpenClanProfile"), false);

  // Advance to Nov 27 -> CWL month rolls to "2026-12", old November lock no longer applies
  clock = Date.UTC(2026, 10, 27, 10, 0, 0);
  await watcher2.refreshOnce();
  const replyNov27 = await clansHandler2.handleCwlClans();
  assert.ok(replyNov27.includes("1. Clan Lock (Unranked): Open, 3/15 filled, 12 spots open"));

  // Over 60 days after November ends (Jan 30, 2027), watcher prunes "2026-11" rows
  clock = Date.UTC(2027, 0, 30, 10, 0, 0);
  await watcher2.refreshOnce();
  assert.equal(prunedCutoffs.includes("2026-12"), true);
  assert.equal(stateRows.has("#2PYLQGRJ:2026-11"), false);
});

test("watcher posts clan-is-full alert once per clan per CWL month across restarts and handles started/empty ALERT_CHANNEL_ID", async () => {
  let clock = Date.UTC(2026, 10, 2, 10, 0, 0); // "2026-11"
  const stateRows = new Map();
  const sentAlerts = [];

  const sharedStore = {
    isConfigured: () => true,
    async listClans() {
      return [
        { tag: "#2PYLQGRJ", name: "Alpha\nLine", addedBy: 1001, addedAt: 100 },
        { tag: "#2UVCJ890", name: "Beta Started", addedBy: 1001, addedAt: 200 },
      ];
    },
    async getSetting() {
      return null;
    },
    async getClanStatesForMonth(cwlMonth) {
      return Array.from(stateRows.values()).filter((r) => r.cwlMonth === cwlMonth);
    },
    async lockClan(tag, cwlMonth, nowMs) {
      const key = `${tag}:${cwlMonth}`;
      const existing = stateRows.get(key) || {
        tag,
        cwlMonth,
        lockedAt: null,
        fullAlertSentAt: null,
        adminMark: null,
      };
      if (!existing.lockedAt) existing.lockedAt = nowMs;
      stateRows.set(key, existing);
    },
    async markFullAlertSent(tag, cwlMonth, nowMs) {
      const key = `${tag}:${cwlMonth}`;
      const existing = stateRows.get(key) || {
        tag,
        cwlMonth,
        lockedAt: null,
        fullAlertSentAt: null,
        adminMark: null,
      };
      if (!existing.fullAlertSentAt) existing.fullAlertSentAt = nowMs;
      stateRows.set(key, existing);
    },
  };

  const clash = {
    isConfigured: () => true,
    async getClan(tag) {
      return {
        tag,
        name: tag === "#2PYLQGRJ" ? "Alpha\nLine" : "Beta Started",
        type: "open",
        description: tag === "#2UVCJ890" ? "Nations CWL started!" : "Open for CWL",
        warLeague: "Unranked",
        members: makeMembers(15, 18),
      };
    },
    async getCwlGroup() {
      return null;
    },
  };

  // Empty ALERT_CHANNEL_ID suppresses alerts while still saving lock
  const noAlertWatcher = createWatcher({
    store: sharedStore,
    clash,
    logger: silentLogger(),
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
    alertChannelId: "",
    sendAlert: (ch, msg) => sentAlerts.push({ ch, msg }),
  });
  await noAlertWatcher.refreshOnce();
  assert.equal(sentAlerts.length, 0);
  assert.ok(stateRows.get("#2PYLQGRJ:2026-11").lockedAt > 0);
  assert.equal(stateRows.get("#2PYLQGRJ:2026-11").fullAlertSentAt, null);

  // With ALERT_CHANNEL_ID configured, Alpha gets alerted once (Beta is already "CWL started")
  const watcher1 = createWatcher({
    store: sharedStore,
    clash,
    logger: silentLogger(),
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
    alertChannelId: "C-alerts",
    sendAlert: (ch, msg) => sentAlerts.push({ ch, msg }),
    isAlertChannelConnected: () => true,
  });
  await watcher1.refreshOnce();
  await watcher1.refreshOnce();
  assert.equal(sentAlerts.length, 1);
  assert.deepEqual(sentAlerts[0], {
    ch: "C-alerts",
    msg: "Alpha Line (Unranked) is full: 15/15. Time to close it and start CWL.",
  });

  // Restart with the same store posts nothing more in the same CWL month
  clock += 2 * 60 * 1000;
  const watcher2 = createWatcher({
    store: sharedStore,
    clash,
    logger: silentLogger(),
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
    alertChannelId: "C-alerts",
    sendAlert: (ch, msg) => sentAlerts.push({ ch, msg }),
    isAlertChannelConnected: () => true,
  });
  await watcher2.refreshOnce();
  assert.equal(sentAlerts.length, 1);

  // Next CWL month ("2026-12") allows a new alert once
  clock = Date.UTC(2026, 10, 27, 10, 0, 0);
  await watcher2.refreshOnce();
  assert.equal(sentAlerts.length, 2);
  assert.equal(
    sentAlerts[1].msg,
    "Alpha Line (Unranked) is full: 15/15. Time to close it and start CWL."
  );
});

test("watcher retries disconnected alert chat up to 10 minutes and logs missed after 10 minutes", async () => {
  let clock = Date.UTC(2026, 10, 2, 10, 0, 0);
  let channelConnected = false;
  let listedTag = "#2PYLQGRJ";
  const warnings = [];
  const sentAlerts = [];
  const stateRows = new Map();

  const logger = {
    ...silentLogger(),
    warn(...args) {
      warnings.push(args.join(" "));
    },
  };

  const store = {
    isConfigured: () => true,
    async listClans() {
      return [{ tag: listedTag, name: "Retry Clan", addedBy: 1001, addedAt: 100 }];
    },
    async getSetting() {
      return null;
    },
    async getClanStatesForMonth(cwlMonth) {
      return Array.from(stateRows.values()).filter((r) => r.cwlMonth === cwlMonth);
    },
    async lockClan(tag, cwlMonth, nowMs) {
      stateRows.set(`${tag}:${cwlMonth}`, {
        tag,
        cwlMonth,
        lockedAt: nowMs,
        fullAlertSentAt: null,
        adminMark: null,
      });
    },
    async markFullAlertSent(tag, cwlMonth, nowMs) {
      const row = stateRows.get(`${tag}:${cwlMonth}`);
      if (row) row.fullAlertSentAt = nowMs;
    },
  };

  const clash = {
    isConfigured: () => true,
    async getClan(tag) {
      return {
        tag,
        name: tag === "#2PYLQGRJ" ? "Retry Clan" : "Timeout Clan",
        type: "open",
        description: "",
        warLeague: "Unranked",
        members: makeMembers(15, 18),
      };
    },
    async getCwlGroup() {
      return null;
    },
  };

  const watcher = createWatcher({
    store,
    clash,
    logger,
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
    alertChannelId: "C-alerts",
    sendAlert: (ch, msg) => sentAlerts.push({ ch, msg }),
    isAlertChannelConnected: () => channelConnected,
  });

  // t=0: locked while disconnected -> no alert sent, no "missed" warning yet
  await watcher.refreshOnce();
  assert.equal(sentAlerts.length, 0);
  assert.equal(warnings.length, 0);

  // t=8m: reconnects within 10 minutes -> delivers pending alert once
  clock += 8 * 60 * 1000;
  channelConnected = true;
  await watcher.refreshOnce();
  assert.equal(sentAlerts.length, 1);
  assert.ok(stateRows.get("#2PYLQGRJ:2026-11").fullAlertSentAt > 0);

  // Second clan locks while disconnected and stays disconnected >10 minutes -> logs "missed" once
  listedTag = "#2UVCJ890";
  channelConnected = false;
  clock += 2 * 60 * 1000;
  await watcher.refreshOnce();
  assert.equal(sentAlerts.length, 1);

  clock += 11 * 60 * 1000;
  channelConnected = true; // even after reconnect >10m later, expired alert is not sent late
  await watcher.refreshOnce();
  await watcher.refreshOnce();
  assert.equal(sentAlerts.length, 1);
  const missedLogs = warnings.filter((w) => w.toLowerCase().includes("missed"));
  assert.equal(missedLogs.length, 1);
});

test("watcher retries alert when sendAlert returns false and marks sent once accepted", async () => {
  let clock = Date.UTC(2026, 10, 5, 12, 0, 0);
  let acceptAlert = false;
  const sentAlerts = [];
  const stateRows = new Map();

  const watcher = createWatcher({
    store: {
      isConfigured: () => true,
      async listClans() {
        return [{ tag: "#2PYLQGRJ", name: "Retry Clan", addedBy: 1001, addedAt: 100 }];
      },
      async getSetting() {
        return null;
      },
      async getClanStatesForMonth(cwlMonth) {
        return Array.from(stateRows.values()).filter((r) => r.cwlMonth === cwlMonth);
      },
      async lockClan(tag, cwlMonth, nowMs) {
        stateRows.set(`${tag}:${cwlMonth}`, {
          tag,
          cwlMonth,
          lockedAt: nowMs,
          fullAlertSentAt: null,
          adminMark: null,
        });
      },
      async markFullAlertSent(tag, cwlMonth, nowMs) {
        const row = stateRows.get(`${tag}:${cwlMonth}`);
        if (row) row.fullAlertSentAt = nowMs;
      },
    },
    clash: {
      isConfigured: () => true,
      async getClan(tag) {
        return {
          tag,
          name: "Retry Clan",
          type: "open",
          description: "",
          warLeague: "Unranked",
          members: makeMembers(15, 18),
        };
      },
      async getCwlGroup() {
        return null;
      },
    },
    logger: silentLogger(),
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
    alertChannelId: "C-alerts",
    sendAlert: (ch, msg) => {
      if (!acceptAlert) return false;
      sentAlerts.push({ ch, msg });
      return true;
    },
  });

  // Poll 1: sendAlert rejects frame (returns false) -> leaves alert unmarked for retry.
  await watcher.refreshOnce();
  assert.equal(sentAlerts.length, 0);
  assert.equal(stateRows.get("#2PYLQGRJ:2026-11").fullAlertSentAt, null);

  // Poll 2: sendAlert accepts -> alert sent and marked in DB cleanly.
  clock += 2 * 60 * 1000;
  acceptAlert = true;
  await watcher.refreshOnce();
  assert.equal(sentAlerts.length, 1);
  assert.ok(stateRows.get("#2PYLQGRJ:2026-11").fullAlertSentAt > 0);
});

test("watcher preserves last known master1Th on transient DB getSetting failure", async () => {
  let clock = Date.UTC(2026, 10, 5, 12, 0, 0);
  let settingDown = false;
  let memberCount = 14;
  const warnings = [];
  const stateRows = new Map();

  const logger = {
    ...silentLogger(),
    warn(...args) {
      warnings.push(args.join(" "));
    },
  };

  const watcher = createWatcher({
    store: {
      isConfigured: () => true,
      async listClans() {
        return [{ tag: "#2PYLQGRJ", name: "Master One", addedBy: 1001, addedAt: 100 }];
      },
      async getSetting() {
        if (settingDown) throw new Error("D1 read failed");
        return "19";
      },
      async getClanStatesForMonth(cwlMonth) {
        return Array.from(stateRows.values()).filter((r) => r.cwlMonth === cwlMonth);
      },
      async lockClan(tag, cwlMonth, nowMs) {
        stateRows.set(`${tag}:${cwlMonth}`, {
          tag,
          cwlMonth,
          lockedAt: nowMs,
          fullAlertSentAt: null,
          adminMark: null,
        });
      },
    },
    clash: {
      isConfigured: () => true,
      async getClan(tag) {
        return {
          tag,
          name: "Master One",
          type: "open",
          description: "",
          warLeague: "Unranked",
          members: makeMembers(memberCount, 19),
        };
      },
      async getCwlGroup() {
        return null;
      },
    },
    logger,
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
  });

  // Poll 1: learns master1_th=19 with 14/15 TH19 members (not full yet).
  await watcher.refreshOnce();
  assert.equal(stateRows.has("#2PYLQGRJ:2026-11"), false);

  // Poll 2: DB getSetting throws as 15th TH19 joins -> preserves 19 so 15/15 locks clan cleanly.
  clock += 2 * 60 * 1000;
  settingDown = true;
  memberCount = 15;
  await watcher.refreshOnce();
  assert.equal(stateRows.has("#2PYLQGRJ:2026-11"), true);
  assert.ok(warnings.some((w) => w.includes("master1_th")));
});

test("watcher preserves last known manual spot overrides on transient DB failure and avoids false locks", async () => {
  let clock = Date.UTC(2026, 10, 5, 12, 0, 0);
  let overridesDown = false;
  const warnings = [];
  const stateRows = new Map();
  const boardWrites = [];

  const logger = {
    ...silentLogger(),
    warn(...args) {
      warnings.push(args.join(" "));
    },
  };

  const watcher = createWatcher({
    store: {
      isConfigured: () => true,
      async listClans() {
        return [{ tag: "#2PYLQGRJ", name: "Seed Clan", addedBy: 1001, addedAt: 100 }];
      },
      async getSetting() {
        return "18";
      },
      async getClanStatesForMonth(cwlMonth) {
        return Array.from(stateRows.values()).filter((r) => r.cwlMonth === cwlMonth);
      },
      async listClanSpotOverrides() {
        if (overridesDown) throw new Error("DB read timeout");
        return { "#2PYLQGRJ": 25 };
      },
      async lockClan(tag, cwlMonth, nowMs) {
        stateRows.set(`${tag}:${cwlMonth}`, {
          tag,
          cwlMonth,
          lockedAt: nowMs,
          fullAlertSentAt: null,
          adminMark: null,
        });
      },
      async replaceBoard(entries) {
        boardWrites.push(entries);
      },
    },
    clash: {
      isConfigured: () => true,
      async getClan(tag) {
        return {
          tag,
          name: "Seed Clan",
          type: "open",
          description: "",
          warLeague: "Unranked",
          members: makeMembers(15, 18),
        };
      },
      async getCwlGroup() {
        return null;
      },
    },
    logger,
    now: () => clock,
    leagueSpots: LEAGUE_SPOTS,
  });

  // Poll 1: learns manual 25-spot override -> 15/25 is NOT full (no lock).
  await watcher.refreshOnce();
  assert.equal(stateRows.size, 0);
  assert.equal(boardWrites[0][0].spots, 25);

  // Poll 2: listClanSpotOverrides throws -> preserves 25-spot override so 15/25 still does NOT falsely lock.
  clock += 2 * 60 * 1000;
  overridesDown = true;
  await watcher.refreshOnce();
  assert.equal(stateRows.size, 0);
  assert.equal(boardWrites[1][0].spots, 25);
  assert.ok(warnings.some((w) => w.includes("spot overrides")));
});
