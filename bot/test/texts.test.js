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
    "Usage: !settext <name> <text|default>\nNames: help, cwl, cwlrules, clans, bonus, fwa";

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
  const startingGuide = createTexts(first.commands).getText("cwlrules");

  await first.app.start();
  assert.equal(store.initCalls, 1);

  const saveResult = await first.app.texts.handleSetText({ argsText: "cwlrules Line one\r\nLine two\nLine three", userNo: 1001 });
  assert.equal(saveResult, "Saved: cwlrules");

  const immediateRead = await first.sendChat("!cwlrules", 2002);
  assert.equal(immediateRead.reply, "Line one\nLine two\nLine three");
  assert.equal(store.texts.get("cwlrules"), "Line one\nLine two\nLine three");

  // Full text body must never appear in logger output.
  for (const [, line] of logger.entries) {
    assert.ok(!line.includes("Line one"));
    assert.ok(!line.includes("Line two"));
  }

  await first.app.stop();

  // Restart into a fresh app instance backed by the same store.
  const second = createTestAppHarness({ store, logger });
  await second.app.start();

  const afterRestartRead = await second.sendChat("!cwlrules", 2002);
  assert.equal(afterRestartRead.reply, "Line one\nLine two\nLine three");

  const resetResult = await second.app.texts.handleSetText({ argsText: "CWLRULES default", userNo: 1001 });
  assert.equal(resetResult, "Back to the starting text: cwlrules");

  const afterResetRead = await second.sendChat("!cwlrules", 2002);
  assert.equal(afterResetRead.reply, startingGuide);
  assert.equal(store.texts.has("cwlrules"), false);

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
  assert.ok(reply.reply.startsWith("Unknown command: !settext"));
  assert.equal(store.texts.size, 0);
  assert.equal(store.changes.length, 0);

  const publicGuide = await harness.sendChat("!cwlrules", 2002);
  assert.equal(publicGuide.reply, createTexts(harness.commands).getText("cwlrules"));

  await harness.app.stop();
});


test("!setlink validates usage, th<level> syntax, and level range 8-30 (S10)", async () => {
  const commands = loadCommandsFile();
  const store = createFakeStore();
  const texts = createTexts(commands, { store, logger: createFakeLogger(), now: () => 2000 });
  const sampleLink = "https://link.clashofclans.com/en?action=OpenLayout&id=TH19%3AWB%3ATEST";

  assert.equal(await texts.handleSetLink({ argsText: "", userNo: 1001 }), "Usage: !setlink th<level> <link|default>");
  assert.equal(
    await texts.handleSetLink({ argsText: "19 " + sampleLink, userNo: 1001 }),
    "Invalid Town Hall level. Use th<level> with a whole number from 8 to 30.\nUsage: !setlink th<level> <link|default>"
  );
  assert.equal(
    await texts.handleSetLink({ argsText: "thabc " + sampleLink, userNo: 1001 }),
    "Invalid Town Hall level. Use th<level> with a whole number from 8 to 30.\nUsage: !setlink th<level> <link|default>"
  );
  assert.equal(
    await texts.handleSetLink({ argsText: "th7 " + sampleLink, userNo: 1001 }),
    "Invalid Town Hall level (TH7). Level must be a whole number from 8 to 30."
  );
  assert.equal(
    await texts.handleSetLink({ argsText: "th31 " + sampleLink, userNo: 1001 }),
    "Invalid Town Hall level (TH31). Level must be a whole number from 8 to 30."
  );
  assert.equal(
    await texts.handleSetLink({ argsText: "th19   ", userNo: 1001 }),
    "Missing link or 'default'.\nUsage: !setlink th<level> <link|default>"
  );
  assert.equal(store.changes.length, 0);

  // Boundary levels 8 and 30 are accepted.
  assert.equal(await texts.handleSetLink({ argsText: `th8 ${sampleLink}`, userNo: 1001 }), "Saved the TH8 link.");
  assert.equal(await texts.handleSetLink({ argsText: `th30 ${sampleLink}`, userNo: 1001 }), "Saved the TH30 link.");
});

test("!setlink adds TH19 first in !links, persists across restart, and resets default (S10)", async () => {
  const store = createFakeStore();
  const logger = createFakeLogger();
  const first = createTestAppHarness({ store, logger });
  const th19Link = "https://link.clashofclans.com/en?action=OpenLayout&id=TH19%3AWB%3ANEW01";
  const th15Custom = "https://link.clashofclans.com/en?action=OpenLayout&id=TH15%3AWB%3ACUST";
  const startingTh15 = first.commands.baseLinks["15"];

  await first.app.start();

  const save19 = await first.app.texts.handleSetLink({ argsText: `TH19 ${th19Link}`, userNo: 1001 });
  assert.equal(save19, "Saved the TH19 link.");
  assert.equal(store.texts.get("th19"), th19Link);

  const single19 = await first.sendChat("!th19", 2002);
  assert.ok(single19.reply.includes(th19Link));
  const spaced19 = await first.sendChat("!th 19", 2002);
  assert.ok(spaced19.reply.includes(th19Link));

  const allLinks = await first.sendChat("!links", 2002);
  assert.ok(allLinks.reply.indexOf("TH19") !== -1);
  assert.ok(allLinks.reply.indexOf("TH19") < allLinks.reply.indexOf("TH18"));
  assert.ok(allLinks.reply.includes(th19Link));

  const save15 = await first.app.texts.handleSetLink({ argsText: `th15 ${th15Custom}`, userNo: 1001 });
  assert.equal(save15, "Saved the TH15 link.");

  await first.app.stop();

  // Restart with the same store.
  const second = createTestAppHarness({ store, logger });
  await second.app.start();

  const th19AfterRestart = await second.sendChat("!th19", 2002);
  assert.ok(th19AfterRestart.reply.includes(th19Link));
  const th15AfterRestart = await second.sendChat("!th15", 2002);
  assert.ok(th15AfterRestart.reply.includes(th15Custom));

  // Reset TH15 (exists in commands.json) -> restores starting link.
  const reset15 = await second.app.texts.handleSetLink({ argsText: "th15 default", userNo: 1001 });
  assert.equal(reset15, "Back to the starting TH15 link.");
  assert.ok((await second.sendChat("!th15", 2002)).reply.includes(startingTh15));
  assert.equal(store.texts.has("th15"), false);

  // Reset TH19 (now in commands.json) -> restores starting link.
  const reset19 = await second.app.texts.handleSetLink({ argsText: "th19 default", userNo: 1001 });
  assert.equal(reset19, "Back to the starting TH19 link.");
  assert.equal(store.texts.has("th19"), false);

  const linksAfterReset = await second.sendChat("!links", 2002);
  assert.ok(linksAfterReset.reply.includes("TH19"));
  assert.ok(!(await second.sendChat("!th19", 2002)).reply.includes(th19Link));

  await second.app.stop();
});

test("!setlink rejects non-Clash URLs, spaces, control chars, >300 chars, and preserves links on DB outage", async () => {
  const commands = loadCommandsFile();
  const store = createFakeStore();
  const texts = createTexts(commands, { store, logger: createFakeLogger(), now: () => 3000 });
  const startingTh15 = commands.baseLinks["15"];

  const badLinks = [
    ["https://example.com/en?action=OpenLayout", "must start with https://link.clashofclans.com/"],
    ["http://link.clashofclans.com/en?action=OpenLayout", "must start with https://link.clashofclans.com/"],
    ["javascript:alert(1)", "must start with https://link.clashofclans.com/"],
    ["https://link.clashofclans.com/", "must be a full https://link.clashofclans.com/ link"],
    ["https://link.clashofclans.com/en?action=Open Layout", "cannot contain spaces"],
    ["https://link.clashofclans.com/en\x07?a=1", "cannot contain control characters"],
  ];

  for (const [link, expectedFragment] of badLinks) {
    const reply = await texts.handleSetLink({ argsText: `th15 ${link}`, userNo: 1001 });
    assert.ok(reply.includes(expectedFragment), `Expected '${expectedFragment}' in '${reply}'`);
  }
  assert.ok(texts.getSingleLinkReply("15").includes(startingTh15));
  assert.equal(store.changes.length, 0);

  // Length boundary: 300 chars succeeds, 301 chars fails.
  const prefix = "https://link.clashofclans.com/en?id=";
  const exact300 = prefix + "x".repeat(300 - prefix.length);
  const over300 = prefix + "y".repeat(301 - prefix.length);

  assert.equal(await texts.handleSetLink({ argsText: `th15 ${exact300}`, userNo: 1001 }), "Saved the TH15 link.");
  assert.ok(texts.getSingleLinkReply("15").includes(exact300));

  const tooLongReply = await texts.handleSetLink({ argsText: `th15 ${over300}`, userNo: 1001 });
  assert.ok(tooLongReply.includes("too long (301 chars; max 300)"));
  assert.ok(texts.getSingleLinkReply("15").includes(exact300));

  // Store outage keeps existing override intact on save and reset.
  const failingStore = createFakeStore({ failOnWrite: true, failOnDelete: true });
  const textsOutage = createTexts(commands, {
    store: failingStore,
    logger: createFakeLogger(),
    now: () => 3000,
  });
  textsOutage.setOverride("th19", "https://link.clashofclans.com/en?id=EXISTING");

  assert.equal(
    await textsOutage.handleSetLink({ argsText: `th19 ${exact300}`, userNo: 1001 }),
    "Nothing was saved: database is not available right now."
  );
  assert.ok(textsOutage.getSingleLinkReply("19").includes("EXISTING"));

  assert.equal(
    await textsOutage.handleSetLink({ argsText: "th19 default", userNo: 1001 }),
    "Nothing was saved: database is not available right now."
  );
  assert.ok(textsOutage.getSingleLinkReply("19").includes("EXISTING"));
});

test("non-admin cannot run !setlink and store remains untouched (negative authz)", async () => {
  const store = createFakeStore();
  const harness = createTestAppHarness({ store, adminUserNos: [1001] });
  await harness.app.start();

  const reply = await harness.sendChat(
    "!setlink th19 https://link.clashofclans.com/en?action=OpenLayout&id=HACKED",
    2002
  );
  assert.ok(reply.reply.startsWith("Unknown command: !setlink"));
  assert.equal(store.texts.size, 0);
  assert.equal(store.changes.length, 0);

  const th19Reply = await harness.sendChat("!th19", 2002);
  assert.ok(!th19Reply.reply.includes("HACKED"));

  await harness.app.stop();
});

test("createApp skips tampered or invalid saved overrides at startup without crashing or serving bad links", async () => {
  const store = createFakeStore();
  store.texts.set("th18", "https://evil.example/phish");
  store.texts.set("th99", "https://link.clashofclans.com/en?id=TH99");
  store.texts.set("unknown_key", "bad");
  store.texts.set("guide", "bad\x07text");
  store.texts.set("cwl", "x".repeat(2001));

  const logger = createFakeLogger();
  const harness = createTestAppHarness({ store, logger, adminUserNos: [1001] });
  await harness.app.start();

  const th18 = await harness.sendChat("!th18", 2002);
  assert.equal(th18.reply.includes("evil.example"), false);
  assert.ok(th18.reply.includes(harness.commands.baseLinks["18"]));

  const guide = await harness.sendChat("!guide", 2002);
  assert.equal(guide.reply.includes("\x07"), false);

  const cwl = await harness.sendChat("!cwl", 2002);
  assert.notEqual(cwl.reply, "x".repeat(2001));
  assert.ok(logger.entries.some(([level, msg]) => level === "warn" && msg.includes("Ignored invalid")));

  await harness.app.stop();
});
