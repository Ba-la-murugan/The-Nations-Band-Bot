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
  let failReads = false;
  let failWrites = false;

  return {
    clans,
    clanStates,
    setFailReads(v) { failReads = v; },
    setFailWrites(v) { failWrites = v; },
    isConfigured: () => false,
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
