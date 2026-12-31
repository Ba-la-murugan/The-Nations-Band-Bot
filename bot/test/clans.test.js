const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  extractTagInput,
  sortClansForDisplay,
  createClansHandler,
} = require("../src/cwl/clans");
const { StoreUnavailableError } = require("../src/store");
const { ClashApiError } = require("../src/clash");
const { createApp } = require("../src/index");
const { loadCommandsFile, validateEnv } = require("../src/config");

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

function makeFakeStore(initialClans = []) {
  const clans = initialClans.map((c) => ({ ...c }));
  const clanStates = new Map();
  const settings = new Map();
  let configured = false;
  let failReads = false;
  let failWrites = false;

  return {
    clans,
    clanStates,
    settings,
    setConfigured(v) { configured = v; },
    setFailReads(v) { failReads = v; },
    setFailWrites(v) { failWrites = v; },
    isConfigured: () => configured,
    getDatabaseState: () => ({ configured: false, ok: true, problemSince: 0 }),
    async listClans() {
      if (failReads) throw new StoreUnavailableError();
      return clans.map((c) => ({ ...c }));
    },
    async addClans(toAdd, adminUserNo, nowMs = 1000) {
      if (failWrites) throw new StoreUnavailableError();
      for (const entry of toAdd) {
        clans.push({ tag: entry.tag, name: entry.name, addedBy: adminUserNo, addedAt: nowMs });
      }
      return toAdd;
    },
    async removeClans(tags) {
      if (failWrites) throw new StoreUnavailableError();
      const set = new Set(tags);
      for (let i = clans.length - 1; i >= 0; i--) {
        if (set.has(clans[i].tag)) {
          clanStates.delete(clans[i].tag);
          clans.splice(i, 1);
        }
      }
      return tags;
    },
    async getClanStatesForMonth(cwlMonth) {
      if (failReads) throw new StoreUnavailableError();
      const rows = [];
      for (const row of clanStates.values()) {
        if (row.cwlMonth === cwlMonth) rows.push({ ...row });
      }
      return rows;
    },
    async setClanMarks(tags, cwlMonth, mark, adminUserNo, nowMs = 1000) {
      if (failWrites) throw new StoreUnavailableError();
      for (const tag of tags) {
        const prev = clanStates.get(tag) || {
          tag,
          cwlMonth,
          lockedAt: null,
          fullAlertSentAt: null,
          adminMark: null,
          markedBy: null,
          markedAt: null,
        };
        clanStates.set(tag, {
          ...prev,
          cwlMonth,
          adminMark: mark,
          markedBy: adminUserNo,
          markedAt: nowMs,
        });
      }
      return tags;
    },
    async getSetting(name) {
      if (failReads) throw new StoreUnavailableError();
      return settings.has(name) ? settings.get(name) : null;
    },
    async setSetting(name, value) {
      if (failWrites) throw new StoreUnavailableError();
      settings.set(name, String(value));
    },
  };
}

test("extractTagInput accepts tags, O-to-0 normalization, and Clash links, and rejects malformed inputs", () => {
  assert.equal(extractTagInput("2pylqgro"), "#2PYLQGR0");
  assert.equal(extractTagInput("#2PYLQGRJ"), "#2PYLQGRJ");
  assert.equal(
    extractTagInput("https://link.clashofclans.com/en?action=OpenClanProfile&tag=2pylqgro"),
    "#2PYLQGR0"
  );
  assert.equal(
    extractTagInput("https://link.clashofclans.com/en?action=OpenClanProfile&tag=%232UVCJ890"),
    "#2UVCJ890"
  );
  assert.equal(extractTagInput("https://link.clashofclans.com/en?action=OpenClanProfile"), null);
  assert.equal(extractTagInput("javascript:alert(1)"), null);
  assert.equal(extractTagInput("#AB"), null);
  assert.equal(extractTagInput("#2PYLQGRJ02899"), null);
  assert.equal(extractTagInput("#2BAD!TAG"), null);
});

test("!addclan validates all tags first, never opens links, skips missing/duplicates, and enforces 20-clan cap", async () => {
  const store = makeFakeStore([
    { tag: "#2PYLQGRJ", name: "Existing Clan", addedBy: 1001, addedAt: 100 },
  ]);
  const lookedUpTags = [];
  const clash = {
    async getClan(tag) {
      lookedUpTags.push(tag);
      if (tag === "#2UVCJ890") {
        return { tag: "#2UVCJ890", name: "Nations\nTwo", warLeague: "Master League I" };
      }
      if (tag === "#9PQLY029") {
        return null;
      }
      throw new ClashApiError("upstream error");
    },
  };

  const handler = createClansHandler({ store, clash, logger: silentLogger() });

  // Empty args -> usage text
  const emptyReply = await handler.handleAddClan({ argsText: "   ", userNo: 1001 });
  assert.ok(emptyReply.includes("Usage: !addclan"));

  // One bad tag refuses whole command with zero game or DB calls
  const badReply = await handler.handleAddClan({
    argsText: "#2UVCJ890 #BADTAG!",
    userNo: 1001,
  });
  assert.ok(badReply.includes("Usage: !addclan"));
  assert.equal(lookedUpTags.length, 0);
  assert.equal(store.clans.length, 1);

  // Mix of valid link, duplicate, unknown clan, and API failure
  const mixedReply = await handler.handleAddClan({
    argsText:
      "https://link.clashofclans.com/en?action=OpenClanProfile&tag=2uvcj89o #2PYLQGRJ #9PQLY029 #8PQLY029",
    userNo: 1001,
  });
  assert.deepEqual(lookedUpTags, ["#2UVCJ890", "#9PQLY029", "#8PQLY029"]);
  assert.ok(mixedReply.includes("Added: Nations Two (Master League I)"));
  assert.ok(mixedReply.includes("Skipped: #2PYLQGRJ (already listed)"));
  assert.ok(mixedReply.includes("Skipped: #9PQLY029 (not found)"));
  assert.ok(mixedReply.includes("Skipped: #8PQLY029 (could not check right now)"));
  assert.equal(store.clans.length, 2);

  // 20-clan limit refuses 21st clan
  while (store.clans.length < 20) {
    const idx = String(store.clans.length).padStart(2, "0").replace(/1/g, "2").replace(/3/g, "8").replace(/4/g, "9").replace(/5/g, "P").replace(/6/g, "Y").replace(/7/g, "L");
    store.clans.push({ tag: `#2PYL${idx}`, name: `Clan ${store.clans.length}`, addedBy: 1001, addedAt: 200 });
  }
  const fullReply = await handler.handleAddClan({ argsText: "#2QQQQQQQ", userNo: 1001 });
  assert.ok(fullReply.includes("maximum of 20 clans"));
  assert.equal(store.clans.length, 20);
});

test("!removeclan resolves display numbers before removing, cascades state, and refuses bad items", async () => {
  const store = makeFakeStore([
    { tag: "#2PYLQGRJ", name: "Clan M2", addedBy: 1001, addedAt: 100 },
    { tag: "#2UVCJ890", name: "Clan M1", addedBy: 1001, addedAt: 200 },
    { tag: "#8PQLY029", name: "Clan M3", addedBy: 1001, addedAt: 300 },
  ]);
  store.clanStates.set("#2PYLQGRJ", { lockedAt: 500 });
  store.clanStates.set("#8PQLY029", { lockedAt: 600 });

  const leagues = new Map([
    ["#2PYLQGRJ", "Master League II"],
    ["#2UVCJ890", "Master League I"],
    ["#8PQLY029", "Master League III"],
  ]);

  const ordered = sortClansForDisplay(store.clans, (t) => leagues.get(t));
  assert.deepEqual(
    ordered.map((c) => c.tag),
    ["#2UVCJ890", "#2PYLQGRJ", "#8PQLY029"]
  );

  const handler = createClansHandler({
    store,
    clash: {},
    logger: silentLogger(),
    getLeagueForTag: (t) => leagues.get(t),
  });

  // No args -> usage
  assert.ok((await handler.handleRemoveClan({ argsText: "", userNo: 1001 })).includes("Usage: !removeclan"));

  // One unknown item refuses everything
  const badReply = await handler.handleRemoveClan({ argsText: "1 99", userNo: 1001 });
  assert.ok(badReply.includes("Nothing was removed"));
  assert.equal(store.clans.length, 3);

  // Removing "2 3" removes Clan M2 (#2PYLQGRJ) and Clan M3 (#8PQLY029), leaving Clan M1 (#2UVCJ890)
  const okReply = await handler.handleRemoveClan({ argsText: "2 3", userNo: 1001 });
  assert.equal(okReply, "Removed: Clan M2\nRemoved: Clan M3");
  assert.deepEqual(
    store.clans.map((c) => c.tag),
    ["#2UVCJ890"]
  );
  assert.equal(store.clanStates.size, 0);
});

test("!addclan and !removeclan report store failure cleanly and non-admins are refused end-to-end", async () => {
  const store = makeFakeStore([{ tag: "#2PYLQGRJ", name: "Clan One", addedBy: 1001, addedAt: 100 }]);
  let clashCalled = false;
  const clash = {
    async getClan(tag) {
      clashCalled = true;
      return { tag, name: "Clan Two", warLeague: "Master League I" };
    },
  };

  store.setFailWrites(true);
  const handler = createClansHandler({ store, clash, logger: silentLogger() });
  assert.ok(
    (await handler.handleAddClan({ argsText: "#2UVCJ890", userNo: 1001 })).includes("Nothing was saved")
  );
  assert.ok(
    (await handler.handleRemoveClan({ argsText: "1", userNo: 1001 })).includes("Nothing was removed")
  );
  assert.equal(store.clans.length, 1);

  // Non-admin negative path through createApp
  class FakeSocket extends EventEmitter {
    static OPEN = 1;
    send() {}
    close() {}
  }
  clashCalled = false;
  store.setFailWrites(false);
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
    store,
    clash,
  });

  const replies = [];
  await app.router.handleMessage(
    { type: "chat", channelId: "C-test1", userNo: 2002, text: "!addclan #2UVCJ890", msgTid: "m1" },
    (_c, text) => replies.push(text)
  );
  await app.router.handleMessage(
    { type: "chat", channelId: "C-test1", userNo: 2002, text: "!removeclan 1", msgTid: "m2" },
    (_c, text) => replies.push(text)
  );

  assert.equal(replies.length, 2);
  assert.equal(replies[0], "Unavailable command. Use !help for list of commands.");
  assert.equal(replies[1], "Unavailable command. Use !help for list of commands.");
  assert.equal(clashCalled, false);
  assert.equal(store.clans.length, 1);
});

test("!cwlstarted and !cwlnotstarted validate targets, update state immediately, and refuse non-admins", async () => {
  const clock = Date.UTC(2026, 10, 5, 10, 0, 0); // CWL month = "2026-11"
  const store = makeFakeStore([
    { tag: "#2PYLQGRJ", name: "Clan M2", addedBy: 1001, addedAt: 100 },
    { tag: "#2UVCJ890", name: "Clan M1", addedBy: 1001, addedAt: 200 },
    { tag: "#8PQLY029", name: "Clan NoCache", addedBy: 1001, addedAt: 300 },
  ]);

  const cachedMap = new Map([
    [
      "#2UVCJ890",
      {
        fetchedAt: clock,
        clan: {
          tag: "#2UVCJ890",
          name: "Clan M1",
          type: "closed",
          description: "Welcome! CWL not started yet.",
          warLeague: "Master League I",
          members: [],
        },
        cwlGroup: null,
      },
    ],
    [
      "#2PYLQGRJ",
      {
        fetchedAt: clock,
        clan: {
          tag: "#2PYLQGRJ",
          name: "Clan M2",
          type: "open",
          description: "Nations CWL started!",
          warLeague: "Master League II",
          members: [],
        },
        cwlGroup: null,
      },
    ],
  ]);

  const handler = createClansHandler({
    store,
    clash: {},
    logger: silentLogger(),
    now: () => clock,
    leagueSpots: loadCommandsFile().leagueSpots,
    getCachedClan: (tag) => cachedMap.get(tag) || null,
  });

  // Missing args -> usage
  assert.ok((await handler.handleCwlStarted({ argsText: "", userNo: 1001 })).includes("Usage: !cwlstarted"));
  assert.ok(
    (await handler.handleCwlNotStarted({ argsText: "", userNo: 1001 })).includes("Usage: !cwlnotstarted")
  );

  // One bad target refuses all and saves nothing
  const badMark = await handler.handleCwlStarted({ argsText: "1 99", userNo: 1001 });
  assert.ok(badMark.includes("Nothing was saved"));
  assert.equal(store.clanStates.size, 0);

  // Mark #1 (Clan M1) and #3 (Clan NoCache) as started, and #2 (Clan M2) as not started (overriding description)
  const startedReply = await handler.handleCwlStarted({ argsText: "1 #8pqlY029", userNo: 1001 });
  assert.equal(startedReply, "Marked as started: Clan M1\nMarked as started: Clan NoCache");
  const notStartedReply = await handler.handleCwlNotStarted({ argsText: "2", userNo: 1001 });
  assert.equal(notStartedReply, "Marked as not started: Clan M2");

  const cwlReply = await handler.handleCwlClans();
  const lines = cwlReply.split("\n");
  assert.equal(lines[1], "1. Clan M1 (Master 1): CWL started. Join only for your attacks.");
  assert.equal(lines[2], "");
  assert.equal(lines[3], "2. Clan M2 (Master 2): Open, 0/30 filled, 30 spots open");
  assert.equal(lines[4], "https://link.clashofclans.com/en?action=OpenClanProfile&tag=2PYLQGRJ");
  assert.equal(lines[6], "3. Clan NoCache: CWL started. Join only for your attacks.");

  // Newer mark replaces older mark (flip Clan M1 from started -> not started)
  await handler.handleCwlNotStarted({ argsText: "1", userNo: 1001 });
  assert.equal(store.clanStates.get("#2UVCJ890").adminMark, "not_started");
  const flippedReply = await handler.handleCwlClans();
  assert.ok(flippedReply.includes("1. Clan M1 (Master 1): Not open yet"));

  // DB write failure refuses cleanly
  store.setFailWrites(true);
  assert.ok(
    (await handler.handleCwlStarted({ argsText: "1", userNo: 1001 })).includes("Nothing was saved")
  );
  store.setFailWrites(false);

  // Non-admin end-to-end refusal via createApp
  class FakeSocket extends EventEmitter {
    static OPEN = 1;
    send() {}
    close() {}
  }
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
    store,
    clash: {},
    now: () => clock,
  });
  const nonAdminReplies = [];
  await app.router.handleMessage(
    { type: "chat", channelId: "C-test1", userNo: 2002, text: "!cwlstarted 2", msgTid: "ms1" },
    (_c, text) => nonAdminReplies.push(text)
  );
  await app.router.handleMessage(
    { type: "chat", channelId: "C-test1", userNo: 2002, text: "!cwlnotstarted 1", msgTid: "ms2" },
    (_c, text) => nonAdminReplies.push(text)
  );
  assert.ok(nonAdminReplies[0].startsWith("Unknown command: !cwlstarted"));
  assert.ok(nonAdminReplies[1].startsWith("Unknown command: !cwlnotstarted"));
  assert.equal(store.clanStates.get("#2PYLQGRJ").adminMark, "not_started");
  assert.equal(store.clanStates.get("#2UVCJ890").adminMark, "not_started");
});

test("!cwlth<level> and !cwlth <level> validate 8-30, update Unranked counting immediately, and refuse non-admins", async () => {
  let clock = Date.UTC(2026, 10, 5, 10, 0, 0);
  const store = makeFakeStore([
    { tag: "#2PYLQGRJ", name: "Seed Clan", addedBy: 1001, addedAt: 100 },
  ]);
  store.setConfigured(true);

  const fakeClash = {
    isConfigured: () => true,
    async getClan(tag) {
      return {
        tag,
        name: "Seed Clan",
        type: "open",
        description: "",
        warLeague: "Unranked",
        members: [
          { tag: "#9PYL01", name: "A", role: "member", townHallLevel: 18 },
          { tag: "#9PYL02", name: "B", role: "member", townHallLevel: 18 },
          { tag: "#9PYL03", name: "C", role: "member", townHallLevel: 18 },
          { tag: "#9PYL04", name: "D", role: "member", townHallLevel: 19 },
          { tag: "#9PYL05", name: "E", role: "admin", townHallLevel: 19 },
        ],
      };
    },
    async getCwlGroup() {
      return null;
    },
  };

  class FakeSocket extends EventEmitter {
    static OPEN = 1;
    send() {}
    close() {}
  }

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
    store,
    clash: fakeClash,
    now: () => clock,
  });

  await app.watcher.refreshOnce();

  const sendCmd = async (userNo, text, msgTid) => {
    clock += 6000;
    const replies = [];
    await app.router.handleMessage(
      { type: "chat", channelId: "C-test1", userNo, text, msgTid },
      (_c, reply) => replies.push(reply)
    );
    return replies[0];
  };

  // Default TH18 counts all 5 TH18+ members (5/15 filled, 10 open)
  assert.ok((await sendCmd(2002, "!cwlclans", "c0")).includes("5/15 filled, 10 spots open"));

  // Non-admin is refused and setting stays unset
  assert.equal(
    await sendCmd(2002, "!cwlth19", "na1"),
    "Unavailable command. Use !help for list of commands."
  );
  assert.equal(
    await sendCmd(2002, "!cwlth 19", "na2"),
    "Unavailable command. Use !help for list of commands."
  );
  assert.equal(store.settings.has("master1_th"), false);

  // Invalid inputs return usage and write nothing
  for (const [idx, badCmd] of ["!cwlth", "!cwlth 7", "!cwlth7", "!cwlth 31", "!cwlth31", "!cwlth abc", "!cwlth 19.5"].entries()) {
    assert.ok((await sendCmd(1001, badCmd, `bad${idx}`)).includes("Usage: !cwlth<level>"));
  }
  assert.equal(store.settings.has("master1_th"), false);

  // Valid !cwlth19 saves setting and switches Unranked counting immediately
  assert.equal(
    await sendCmd(1001, "!cwlth19", "ok1"),
    "Unranked CWL clans now count only TH19+ accounts."
  );
  assert.equal(store.settings.get("master1_th"), "19");
  assert.ok((await sendCmd(2002, "!cwlclans", "c1")).includes("2/15 filled, 13 spots open"));

  // Website spot override changes capacity in !cwlclans immediately
  store.listClanSpotOverrides = async () => ({ "#2PYLQGRJ": 25 });
  assert.ok((await sendCmd(2002, "!cwlclans", "c2")).includes("2/25 filled, 23 spots open"));

  // Space form ";cwlth 18" switches back cleanly; DB outage handled gracefully
  assert.equal(
    await sendCmd(1001, ";cwlth 18", "ok2"),
    "Unranked CWL clans now count only TH18+ accounts."
  );
  assert.equal(store.settings.get("master1_th"), "18");

  store.setFailWrites(true);
  assert.equal(
    await sendCmd(1001, "!cwlth19", "err1"),
    "Nothing was saved: database is not available right now."
  );
});

test("concurrent !addclan calls serialize through clan list lock and cannot exceed 20 clans", async () => {
  const initialClans = Array.from({ length: 19 }, (_, idx) => ({
    tag: `#2AAA00${String(idx).padStart(2, "0")}`,
    name: `Clan ${idx}`,
    addedBy: 1001,
    addedAt: idx + 1,
  }));
  const store = makeFakeStore(initialClans);
  store.setConfigured(true);

  const handler = createClansHandler({
    store,
    logger: silentLogger(),
    clash: {
      isConfigured: () => true,
      async getClan(tag) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { tag, name: `New ${tag}`, warLeague: "Master League I" };
      },
    },
  });

  const [firstReply, secondReply] = await Promise.all([
    handler.handleAddClan({ argsText: "#2PYLQGRJ", userNo: 1001 }),
    handler.handleAddClan({ argsText: "#2UVCJ890", userNo: 1001 }),
  ]);

  assert.equal(store.clans.length, 20);
  assert.ok(firstReply.includes("Added:"));
  assert.equal(secondReply, "Cannot add clans: the list already holds the maximum of 20 clans.");
});
