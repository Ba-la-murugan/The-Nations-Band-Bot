const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCommandsFile } = require("../src/config");
const { createTexts } = require("../src/texts");
const { StoreUnavailableError } = require("../src/store");
const { createApp } = require("../src/index");

function createFakeLogger() {
  const entries = [];
  return {
    entries,
    setLevel: () => {},
    setSecrets: () => {},
    debug: (...args) => entries.push(["debug", args.join(" ")]),
    info: (...args) => entries.push(["info", args.join(" ")]),
    warn: (...args) => entries.push(["warn", args.join(" ")]),
    error: (...args) => entries.push(["error", args.join(" ")]),
  };
}

function createFakeStore({ failOnWrite = false, failOnDelete = false } = {}) {
  const texts = new Map();
  const changes = [];
  let initCalls = 0;

  return {
    texts,
    changes,
    get initCalls() {
      return initCalls;
    },
    isConfigured: () => true,
    getDatabaseState: () => "ready",
    initSchema: async () => {
      initCalls += 1;
    },
    listTexts: async () =>
      Array.from(texts.entries()).map(([name, value]) => ({ name, value })),
    setText: async (name, value, adminUserNo, nowMs, changeKind) => {
      if (failOnWrite) {
        throw new StoreUnavailableError("Database temporarily unreachable");
      }
      texts.set(name, value);
      changes.push({ name, value, adminUserNo, nowMs, changeKind });
    },
    deleteText: async (name, adminUserNo, nowMs, changeKind) => {
      if (failOnDelete) {
        throw new StoreUnavailableError("Database temporarily unreachable");
      }
      texts.delete(name);
      changes.push({ name, value: null, adminUserNo, nowMs, changeKind });
    },
  };
}

function createTestAppHarness({ store, logger = createFakeLogger(), adminUserNos = [1001] } = {}) {
  const commands = loadCommandsFile();
  let chatHandler = null;
  const sent = [];

  const app = createApp({
    logger,
    now: () => 1700000000000,
    store,
    loadedConfig: {
      commands,
      config: Object.freeze({
        PORT: 0,
        LOG_LEVEL: "WARN",
        ADMIN_USER_NOS: adminUserNos,
        BOT_USER_NO: 9999,
        CHANNEL_IDS: ["C-test"],
        ALERT_CHANNEL_ID: "C-test",
        WS_URL: "",
        BAND_TOKEN: "secret-band-token",
        COC_API_KEY: "secret-coc-key",
        CF_D1_TOKEN: "secret-d1-token",
      }),
    },
    createConnection: () => ({
      connect: () => {},
      close: () => {},
      send: (channelId, reply, meta) => {
        sent.push({ channelId, reply, meta });
        return true;
      },
      onChat: (handler) => {
        chatHandler = handler;
      },
      hasSentMsgTid: () => false,
      getChannelStates: () => [],
      getLastLoginFailure: () => null,
      getLastIncomingAt: () => null,
    }),
    watcher: {
      start: () => {},
      stop: () => {},
      getCachedClan: () => null,
      getGameDataOldestAt: () => null,
    },
    createServer: () => ({
      listening: false,
      once: () => {},
      removeListener: () => {},
      listen: (_port, cb) => cb(),
      address: () => ({ port: 3000 }),
      close: (cb) => cb(),
    }),
  });

  async function sendChat(text, userNo = 1001) {
    await chatHandler({
      type: "chat",
      channelId: "C-test",
      userNo,
      text,
      msgTid: 1,
    });
    return sent[sent.length - 1];
  }

  return { app, sent, commands, sendChat };
}

test("!settext usage lists all six editable names when args are missing or unknown (S10)", async () => {
  const commands = loadCommandsFile();
  const store = createFakeStore();
  const texts = createTexts(commands, { store, logger: createFakeLogger(), now: () => 1000 });

  const expectedUsage =
    "Usage: !settext <name> <text|default>\nNames: help, cwl, clans, guide, bonus, fwa";

  assert.equal(await texts.handleSetText({ argsText: "", userNo: 1001 }), expectedUsage);
  assert.equal(await texts.handleSetText({ argsText: "   ", userNo: 1001 }), expectedUsage);
  assert.equal(
    await texts.handleSetText({ argsText: "unknown Hello world", userNo: 1001 }),
    `Unknown text name.\n${expectedUsage}`
  );
  assert.equal(store.changes.length, 0);
});

test("!settext saves multiline text, persists across app restart, and resets with default (S10)", async () => {
  const store = createFakeStore();
  const logger = createFakeLogger();
  const first = createTestAppHarness({ store, logger });
  const startingGuide = createTexts(first.commands).getText("guide");

  await first.app.start();
  assert.equal(store.initCalls, 1);

  const saveResult = await first.sendChat("!settext guide Line one\r\nLine two\nLine three", 1001);
  assert.equal(saveResult.reply, "Saved: guide");

  const immediateRead = await first.sendChat("!guide", 2002);
  assert.equal(immediateRead.reply, "Line one\nLine two\nLine three");
  assert.equal(store.texts.get("guide"), "Line one\nLine two\nLine three");

  // Full text body must never appear in logger output.
  for (const [, line] of logger.entries) {
    assert.ok(!line.includes("Line one"));
    assert.ok(!line.includes("Line two"));
  }

  await first.app.stop();

  // Restart into a fresh app instance backed by the same store.
  const second = createTestAppHarness({ store, logger });
  await second.app.start();

  const afterRestartRead = await second.sendChat("!guide", 2002);
  assert.equal(afterRestartRead.reply, "Line one\nLine two\nLine three");

  const resetResult = await second.sendChat("!settext GUIDE default", 1001);
  assert.equal(resetResult.reply, "Back to the starting text: guide");

  const afterResetRead = await second.sendChat("!guide", 2002);
  assert.equal(afterResetRead.reply, startingGuide);
  assert.equal(store.texts.has("guide"), false);

  await second.app.stop();
});

test("!settext enforces empty, 2000-char limit, control-char, and store outage guards without overwriting state", async () => {
  const commands = loadCommandsFile();
  const store = createFakeStore();
  const texts = createTexts(commands, { store, logger: createFakeLogger(), now: () => 5000 });

  assert.equal(
    await texts.handleSetText({ argsText: "bonus   ", userNo: 1001 }),
    "Text cannot be empty. Nothing was saved."
  );

  const atLimit = "a".repeat(2000);
  assert.equal(await texts.handleSetText({ argsText: `bonus ${atLimit}`, userNo: 1001 }), "Saved: bonus");
  assert.equal(texts.getText("bonus"), atLimit);

  const overLimit = "b".repeat(2001);
  assert.equal(
    await texts.handleSetText({ argsText: `bonus ${overLimit}`, userNo: 1001 }),
    "Text is too long (2001 chars; max 2000). Nothing was saved."
  );
  assert.equal(texts.getText("bonus"), atLimit);

  assert.equal(
    await texts.handleSetText({ argsText: "bonus bad\x07bell", userNo: 1001 }),
    "Text contains unsupported control characters (only line breaks are allowed). Nothing was saved."
  );
  assert.equal(
    await texts.handleSetText({ argsText: "bonus bad\ttab", userNo: 1001 }),
    "Text contains unsupported control characters (only line breaks are allowed). Nothing was saved."
  );
  assert.equal(texts.getText("bonus"), atLimit);

  const failingStore = createFakeStore({ failOnWrite: true, failOnDelete: true });
  const textsWithOutage = createTexts(commands, {
    store: failingStore,
    logger: createFakeLogger(),
    now: () => 5000,
  });
  textsWithOutage.setOverride("fwa", "Existing override");

  assert.equal(
    await textsWithOutage.handleSetText({ argsText: "fwa New text", userNo: 1001 }),
    "Nothing was saved: database is not available right now."
  );
  assert.equal(textsWithOutage.getText("fwa"), "Existing override");

  assert.equal(
    await textsWithOutage.handleSetText({ argsText: "fwa default", userNo: 1001 }),
    "Nothing was saved: database is not available right now."
  );
  assert.equal(textsWithOutage.getText("fwa"), "Existing override");
});

test("non-admin cannot run !settext and store remains untouched (negative authz)", async () => {
  const store = createFakeStore();
  const harness = createTestAppHarness({ store, adminUserNos: [1001] });
  await harness.app.start();

  const reply = await harness.sendChat("!settext guide Hacked text", 2002);
  assert.equal(reply.reply, "Unavailable command. Use !help for list of commands.");
  assert.equal(store.texts.size, 0);
  assert.equal(store.changes.length, 0);

  const publicGuide = await harness.sendChat("!guide", 2002);
  assert.equal(publicGuide.reply, createTexts(harness.commands).getText("guide"));

  await harness.app.stop();
});
