const test = require("node:test");
const assert = require("node:assert/strict");

const { createTexts } = require("../src/texts");
const { createRouter, COMMAND_SPECS } = require("../src/router");
const { createPermissions } = require("../src/permissions");
const { createCommandWizard, WIZARD_TTL_MS } = require("../src/commands-wizard");
const protocol = require("../src/ws/protocol");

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
    help: "Default help",
    cwl: "Default CWL",
    clans: "Default clans",
    guide: "Default guide",
    bonus: "Default bonus",
    fwa: "Default fwa",
    linksHeader: "Links:",
    thListFormat: "TH{level}",
    thSingleFormat: "TH{level}: {link}",
    invalidTh: "Valid: {range}",
    unknownCommand: "Unknown: {cmd}",
    unavailableCommand: "Unavailable",
  },
  baseLinks: { 18: "https://link.clashofclans.com/en?action=OpenLayout&id=TH18" },
  leagueSpots: { default: 30 },
};

function makeHarness(clockRef = { now: 1000000 }) {
  const savedCommands = [];
  const renamedCommands = [];
  const savedTexts = [];
  const addedAdmins = [];
  const store = {
    isConfigured: () => true,
    upsertCommand: async (name, value, adminUserNo) => {
      savedCommands.push({ name, value, adminUserNo });
    },
    renameCommand: async (oldName, newName, adminUserNo) => {
      renamedCommands.push({ oldName, newName, adminUserNo });
    },
    setText: async (name, value, adminUserNo) => {
      savedTexts.push({ name, value, adminUserNo });
    },
    addAdmin: async (targetUserNo, adminUserNo) => {
      addedAdmins.push({ targetUserNo, adminUserNo });
    },
  };
  const permissions = createPermissions([99, 100]);
  const texts = createTexts(sampleCommands, { store, logger: silentLogger, now: () => clockRef.now });
  const reserved = new Set();
  for (const spec of COMMAND_SPECS) {
    reserved.add(spec.name);
    for (const a of spec.aliases) reserved.add(a);
  }
  const wizard = createCommandWizard({
    store,
    texts,
    permissions,
    botUserNo: 1,
    reservedNames: reserved,
    logger: silentLogger,
    now: () => clockRef.now,
  });
  const router = createRouter({
    botUserNo: 1,
    permissions,
    texts,
    logger: silentLogger,
    tryHandleWizardNumeric: wizard.tryHandleNumericReply,
    handlers: {
      newcmd: wizard.handleNewCmd,
      editcmd: wizard.handleEditCmd,
      setadmin: wizard.handleSetAdmin,
      set: wizard.handleSet,
      confirm: wizard.handleConfirm,
      cancel: wizard.handleCancel,
    },
  });

  async function send(text, userNo = 99, channelId = "C-main", extra = {}) {
    const replies = [];
    await router.handleMessage(
      { type: "chat", channelId, userNo, text, ...extra },
      (_ch, reply) => replies.push(reply)
    );
    return replies[0] || null;
  }

  return { send, store, texts, permissions, savedCommands, renamedCommands, savedTexts, addedAdmins };
}

test("!newcmd previews, saves on !confirm, blocks built-ins/duplicates, and !cancel aborts", async () => {
  const h = makeHarness();

  // Rejects built-in shadow
  const shadow = await h.send("!newcmd help Hijack");
  assert.match(shadow, /built-in command/i);

  // Preview then confirm
  const preview = await h.send("!newcmd discord Join https://discord.gg/nations");
  assert.match(preview, /Preview/i);
  assert.match(preview, /!discord/);
  assert.match(preview, /!confirm/);
  assert.equal(h.savedCommands.length, 0);

  const confirmed = await h.send("!confirm");
  assert.match(confirmed, /Saved !discord/i);
  assert.equal(h.savedCommands.length, 1);
  assert.equal(await h.send("!discord", 42), "Join https://discord.gg/nations");

  // Duplicate rejected
  const dup = await h.send("!newcmd discord Another text");
  assert.match(dup, /already exists/i);

  // Cancel aborts without saving
  await h.send("!newcmd rules Be kind");
  const cancelled = await h.send("!cancel");
  assert.match(cancelled, /Cancelled/i);
  assert.equal(h.savedCommands.length, 1);
});

test("!editcmd edits custom command name (!1) and text (!2) with preview+confirm and has no delete option", async () => {
  const h = makeHarness();
  await h.send("!newcmd discord Old link");
  await h.send("!confirm");

  const list = await h.send("!editcmd");
  assert.match(list, /1\. !help/);
  assert.match(list, /7\. !discord \(custom\)/);

  // Pick custom command #7
  const fieldMenu = await h.send("!7");
  assert.match(fieldMenu, /1\. Command name/);
  assert.match(fieldMenu, /2\. Command text/);
  assert.doesNotMatch(fieldMenu, /delete/i);

  // Rename via !1 -> !set -> !confirm
  const askName = await h.send("!1");
  assert.match(askName, /!set/);
  const renamePreview = await h.send("!set server");
  assert.match(renamePreview, /rename !discord -> !server/i);
  const renameDone = await h.send("!confirm");
  assert.match(renameDone, /Renamed !discord to !server/i);
  assert.equal(h.renamedCommands.length, 1);
  assert.equal(await h.send("!server", 42), "Old link");

  // Edit text via !editcmd -> !7 -> !2 -> !set -> !confirm
  await h.send("!editcmd");
  await h.send("!7");
  await h.send("!2");
  const textPreview = await h.send("!set New link");
  assert.match(textPreview, /Preview/i);
  await h.send("!confirm");
  assert.equal(await h.send("!server", 42), "New link");
});

test("!editcmd edits built-in text directly and enforces TTL, admin isolation, and negative authz", async () => {
  const clock = { now: 1000000 };
  const h = makeHarness(clock);

  // Edit built-in text #2 (!cwl)
  await h.send("!editcmd");
  const builtInPrompt = await h.send("!2");
  assert.match(builtInPrompt, /name is fixed/i);
  await h.send("!set Updated CWL text");
  await h.send("!confirm");
  assert.equal(h.savedTexts.length, 1);
  assert.equal(await h.send("!cwl", 42), "Updated CWL text");

  // Admin B (100) cannot confirm Admin A's (99) pending preview
  await h.send("!newcmd welcome Hello!", 99);
  const otherAdmin = await h.send("!confirm", 100);
  assert.match(otherAdmin, /Nothing to confirm/i);

  // Session expires after 5 minutes
  clock.now += WIZARD_TTL_MS + 1000;
  const expired = await h.send("!confirm", 99);
  assert.match(expired, /Nothing to confirm/i);

  // Negative authz: non-admin (42) refused on every wizard command
  for (const cmd of ["!newcmd x y", "!editcmd", "!set x", "!confirm", "!cancel"]) {
    const reply = await h.send(cmd, 42);
    assert.equal(reply, "Unavailable");
  }
});

test("!editcmd rename handles a command deleted externally before !confirm", async () => {
  const h = makeHarness();
  await h.send("!newcmd temp Hello");
  await h.send("!confirm");

  // Simulate website deleting the row before admin confirms rename.
  h.store.renameCommand = async () => false;

  await h.send("!editcmd");
  await h.send("!7");
  await h.send("!1");
  await h.send("!set renamed");
  const reply = await h.send("!confirm");
  assert.match(reply, /no longer exists/i);
  assert.equal(h.texts.getCustomCommand("renamed"), null);
});

test("protocol.decode extracts deduplicated positive mentionUserNos from mentionUserNoList and extras.mention", () => {
  const frame = JSON.stringify({
    cmd: 93001,
    bdy: {
      ct: "C-abc",
      uno: 99,
      msg: "!setadmin @Leader",
      mentionUserNoList: [555111, "555111", -3, "bad"],
      extras: JSON.stringify({
        mention: '<band:refer user_no="555111">Leader</band:refer> <band:refer user_no="666222">Co</band:refer>',
      }),
    },
  });
  const decoded = protocol.decode(frame, silentLogger);
  assert.equal(decoded.type, "chat");
  assert.deepEqual(decoded.mentionUserNos, [555111, 666222]);
});

test("!setadmin @user previews, requires same-runner !confirm, grants live admin access, and enforces security guards", async () => {
  const clock = { now: 1000000 };
  const h = makeHarness(clock);

  // Non-admin is refused
  const denied = await h.send("!setadmin @NewLeader", 42, "C-main", { mentionUserNos: [777001] });
  assert.equal(denied, "Unavailable");
  assert.equal(h.permissions.isAdmin(777001), false);
  assert.equal(h.addedAdmins.length, 0);

  // Multiple mentions rejected
  const multi = await h.send("!setadmin @A @B", 99, "C-main", { mentionUserNos: [777001, 777002] });
  assert.match(multi, /only one user/i);

  // Bot self and existing admin rejected
  const selfBot = await h.send("!setadmin @Bot", 99, "C-main", { mentionUserNos: [1] });
  assert.match(selfBot, /bot account/i);
  const already = await h.send("!setadmin @Admin2", 99, "C-main", { mentionUserNos: [100] });
  assert.match(already, /already an admin/i);

  // Valid mention opens preview; different admin cannot confirm it
  const preview = await h.send("!setadmin @NewLeader", 99, "C-main", { mentionUserNos: [777001] });
  assert.match(preview, /BAND User ID: 777001/);
  assert.match(preview, /!confirm/);

  const wrongRunner = await h.send("!confirm", 100, "C-main");
  assert.match(wrongRunner, /Nothing to confirm/i);
  assert.equal(h.permissions.isAdmin(777001), false);

  // Original runner confirms -> saved to DB and live immediately
  const confirmed = await h.send("!confirm", 99, "C-main");
  assert.match(confirmed, /Added admin: 777001/);
  assert.deepEqual(h.addedAdmins, [{ targetUserNo: 777001, adminUserNo: 99 }]);
  assert.equal(h.permissions.isAdmin(777001), true);

  // Newly added admin can immediately run !admin
  const newAdminList = await h.send("!admin", 777001, "C-main");
  assert.match(newAdminList, /!setadmin/);

  // Direct numeric ID fallback + !cancel + TTL expiry
  const numericPreview = await h.send("!setadmin 888002", 99, "C-main");
  assert.match(numericPreview, /BAND User ID: 888002/);
  assert.equal(await h.send("!cancel", 99, "C-main"), "Cancelled.");
  assert.equal(h.permissions.isAdmin(888002), false);

  await h.send("!setadmin 888002", 99, "C-main");
  clock.now += WIZARD_TTL_MS + 1000;
  assert.match(await h.send("!confirm", 99, "C-main"), /Nothing to confirm/i);
  assert.equal(h.permissions.isAdmin(888002), false);

  // Static env admins survive dynamic admin list replacement
  h.permissions.loadDynamicAdmins([], { replace: true });
  assert.equal(h.permissions.isAdmin(99), true);
  assert.equal(h.permissions.isAdmin(777001), false);

  // DB outage during !setadmin !confirm must NOT grant in-memory admin rights
  const { StoreUnavailableError } = require("../src/store");
  h.store.addAdmin = async () => {
    throw new StoreUnavailableError("DB offline");
  };
  await h.send("!setadmin @OutageUser", 99, "C-main", { mentionUserNos: [999003] });
  const outageReply = await h.send("!confirm", 99, "C-main");
  assert.match(outageReply, /database is not available/i);
  assert.equal(h.permissions.isAdmin(999003), false);
});
