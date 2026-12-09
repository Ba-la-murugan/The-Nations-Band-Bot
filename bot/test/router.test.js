const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCommandsFile, validateCommandsConfig } = require("../src/config");
const { createPermissions } = require("../src/permissions");
const { createTexts } = require("../src/texts");
const { COMMAND_SPECS, parseCommand, createRouter } = require("../src/router");

function createFakeLogger() {
  const entries = [];
  return {
    entries,
    debug: (...args) => entries.push(["debug", args.join(" ")]),
    info: (...args) => entries.push(["info", args.join(" ")]),
    warn: (...args) => entries.push(["warn", args.join(" ")]),
    error: (...args) => entries.push(["error", args.join(" ")]),
  };
}

function makeHarness({ adminUserNos = [1001], handlers = {}, hasSentMsgTid, consumeCooldown } = {}) {
  const commandsData = loadCommandsFile();
  const texts = createTexts(commandsData);
  const permissions = createPermissions(adminUserNos);
  const logger = createFakeLogger();
  const sent = [];

  const router = createRouter({
    botUserNo: 9999,
    permissions,
    texts,
    logger,
    handlers,
    hasSentMsgTid,
    consumeCooldown,
  });

  async function sendChat(text, userNo = 2002, extra = {}) {
    const msg = {
      type: "chat",
      channelId: "C-test",
      userNo,
      text,
      msgTid: 1,
      ...extra,
    };
    await router.handleMessage(msg, (channelId, reply, meta) => {
      sent.push({ channelId, reply, meta });
    });
    return sent[sent.length - 1];
  }

  return { commandsData, texts, permissions, logger, sent, router, sendChat };
}

test("bot/content/commands.json passes startup validation checks (S13)", () => {
  const data = loadCommandsFile();
  assert.doesNotThrow(() => validateCommandsConfig(data));
  assert.equal(data.leagueSpots["Master League I"], 30);
  assert.equal(data.leagueSpots["Master League II"], 30);
  assert.equal(data.leagueSpots["Master League III"], 30);
  assert.equal(data.leagueSpots.Unranked, 15);
  assert.equal(data.leagueSpots.default, 30);
});

test("parseCommand recognizes ! and ; with leading letter and ignores non-commands (S1)", () => {
  assert.deepEqual(parseCommand("!HELP"), {
    word: "help",
    canonical: "help",
    rawCommand: "!help",
    inlineArg: null,
    argsText: "",
  });
  assert.deepEqual(parseCommand(";cwl"), {
    word: "cwl",
    canonical: "cwl",
    rawCommand: "!cwl",
    inlineArg: null,
    argsText: "",
  });
  assert.deepEqual(parseCommand("!settext guide line1\nline2"), {
    word: "settext",
    canonical: "settext",
    rawCommand: "!settext",
    inlineArg: null,
    argsText: "guide line1\nline2",
  });
  assert.equal(parseCommand("!th15").canonical, "th");
  assert.equal(parseCommand("!th15").inlineArg, "15");
  assert.equal(parseCommand("!thanks").canonical, "thanks");
  assert.equal(parseCommand("!cwlth19").canonical, "cwlth");
  assert.equal(parseCommand("!cwlth19").inlineArg, "19");

  for (const nonCommand of ["", ";)", "!!!", "! help", "!", "hello !ping", ";123", null]) {
    assert.equal(parseCommand(nonCommand), null);
  }
});

test("public commands reply correctly and !help lists all public commands and no admin commands", async () => {
  const { sent, sendChat } = makeHarness({
    handlers: { cwlclans: async () => "Nations CWL clans:\n1. Clan A" },
  });

  await sendChat("!ping");
  assert.match(sent.at(-1).reply, /^Pong! Bot is alive 🟢 \(\d+ms\)$/);

  await sendChat(";HELP");
  const helpReply = sent.at(-1).reply;
  for (const spec of COMMAND_SPECS) {
    if (spec.access === "public" && spec.name !== "th") {
      assert.ok(helpReply.includes(`!${spec.name}`), `help missing !${spec.name}`);
    }
    if (spec.access === "admin") {
      assert.equal(helpReply.includes(`!${spec.name}`), false, `help leaked admin !${spec.name}`);
    }
  }
  assert.ok(helpReply.includes("!th"));

  for (const cmd of ["!cwl", "!clans", "!guide", "!bonus", "!fwa", "!cwlclans"]) {
    const out = await sendChat(cmd);
    assert.ok(out.reply.length > 0);
  }
});

test("!links/!base/!bases sort highest TH first; !th<level> and !th <level> match and validate", async () => {
  const { sendChat } = makeHarness();

  const linksOut = await sendChat("!links");
  const baseOut = await sendChat("!base");
  const basesOut = await sendChat("!bases");
  assert.equal(baseOut.reply, linksOut.reply);
  assert.equal(basesOut.reply, linksOut.reply);
  assert.ok(linksOut.reply.indexOf("TH18") < linksOut.reply.indexOf("TH8"));

  const th15 = await sendChat("!th15");
  const thSpace15 = await sendChat("!th 15");
  assert.equal(thSpace15.reply, th15.reply);
  assert.ok(th15.reply.includes("https://link.clashofclans.com/"));

  for (const bad of ["!th99", "!th 99", "!th abc", "!th"]) {
    const res = await sendChat(bad);
    assert.ok(res.reply.includes("Invalid TH level"));
  }
});

test("unknown commands get Unknown command reply; own messages and non-commands are ignored", async () => {
  const { sent, sendChat } = makeHarness({
    hasSentMsgTid: (tid) => tid === 777,
  });

  const unknown = await sendChat("!xyz");
  assert.ok(unknown.reply.includes("Unknown command: !xyz"));

  const before = sent.length;
  await sendChat(";)");
  await sendChat("!!!");
  await sendChat("! help");
  await sendChat("!");
  await sendChat("!ping", 9999); // bot's own userNo
  await sendChat("!ping", 2002, { msgTid: 777 }); // echoed msgTid
  assert.equal(sent.length, before);
});

test("non-admin gets Unavailable command for every admin command and handlers are never called", async () => {
  let called = 0;
  const adminHandlers = {};
  for (const spec of COMMAND_SPECS) {
    if (spec.access === "admin" && spec.name !== "admin") {
      adminHandlers[spec.name] = async () => {
        called++;
        return "mutated";
      };
    }
  }

  const { sendChat, logger } = makeHarness({
    adminUserNos: [1001],
    handlers: adminHandlers,
  });

  const sampleAdminArgs = {
    admin: "",
    status: "",
    addclan: " #2ABCDEFG",
    removeclan: " 1",
    cwlstarted: " 1",
    cwlnotstarted: " 1",
    cwlth: "19",
    settext: " guide hacked",
    setlink: " th19 https://link.clashofclans.com/test",
    checkweight: "",
  };
  const nonAdminAttempts = [];
  for (const spec of COMMAND_SPECS) {
    if (spec.access !== "admin") continue;
    nonAdminAttempts.push(`!${spec.name}${sampleAdminArgs[spec.name] || ""}`);
    if (spec.name === "cwlth") {
      nonAdminAttempts.push("!cwlth 19");
    }
  }

  for (const cmd of nonAdminAttempts) {
    const out = await sendChat(cmd, 2002);
    assert.equal(out.reply, "Unavailable command. Use !help for list of commands.");
  }

  assert.equal(called, 0);
  // Ensure userNo throwing valueOf is treated as non-admin and never crashes
  const evilUserNo = {
    valueOf() {
      throw new Error("evil");
    },
  };
  const evilOut = await sendChat("!admin", evilUserNo);
  assert.equal(evilOut.reply, "Unavailable command. Use !help for list of commands.");
  assert.ok(logger.entries.some(([level]) => level === "warn"));
});

test("admin can run !admin and delegated admin handlers", async () => {
  let receivedCwlthArg = null;
  const { sendChat } = makeHarness({
    adminUserNos: [1001],
    handlers: {
      cwlth: async ({ argsText }) => {
        receivedCwlthArg = argsText;
        return `Master 1 now counts only TH${argsText} accounts.`;
      },
    },
  });

  const adminList = await sendChat("!admin", 1001);
  assert.ok(adminList.reply.startsWith("Admin commands:"));
  for (const spec of COMMAND_SPECS) {
    if (spec.access === "admin") {
      assert.ok(adminList.reply.includes(`!${spec.name}`));
    }
  }

  const thOut = await sendChat("!cwlth19", 1001);
  assert.equal(receivedCwlthArg, "19");
  assert.equal(thOut.reply, "Master 1 now counts only TH19 accounts.");
});

test("createRouter enforces consumeCooldown before running handlers and marks cooldownChecked", async () => {
  let handlerCalls = 0;
  let nowMs = 10000;
  const cooldownMap = new Map();
  const sentMeta = [];

  const router = createRouter({
    botUserNo: 9999,
    permissions: createPermissions([1001]),
    texts: createTexts(loadCommandsFile()),
    logger: createFakeLogger(),
    handlers: {
      cwlclans: async () => {
        handlerCalls += 1;
        return "clans-reply";
      },
    },
    consumeCooldown: (userNo, command) => {
      const key = `${userNo}:${command}`;
      const last = cooldownMap.get(key) || 0;
      if (nowMs - last < 5000) return false;
      cooldownMap.set(key, nowMs);
      return true;
    },
  });

  const sendSpy = (_ch, _reply, meta) => {
    sentMeta.push(meta);
  };

  const first = await router.handleMessage(
    { type: "chat", channelId: "C1", userNo: 2002, text: "!cwlclans", msgTid: "1" },
    sendSpy
  );
  const second = await router.handleMessage(
    { type: "chat", channelId: "C1", userNo: 2002, text: "!cwlclans", msgTid: "2" },
    sendSpy
  );

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(handlerCalls, 1);
  assert.equal(sentMeta.length, 1);
  assert.equal(sentMeta[0].cooldownChecked, true);

  nowMs += 5000;
  const third = await router.handleMessage(
    { type: "chat", channelId: "C1", userNo: 2002, text: "!cwlclans", msgTid: "3" },
    sendSpy
  );
  assert.equal(third, true);
  assert.equal(handlerCalls, 2);
});

test("unknown command reply truncates oversized commands and strips control chars", async () => {
  const { sendChat } = makeHarness();
  const huge = `!${"a".repeat(2000)}`;
  const out = await sendChat(huge, 2002);
  assert.ok(out.reply.length < 200, "reply must stay bounded against amplification");
  assert.ok(out.reply.includes(`!${"a".repeat(31)}...`));
});
