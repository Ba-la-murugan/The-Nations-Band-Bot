// Command recognition (SPECS S1) and central command routing/admin gate (SPECS S2, DEC-03).

const COMMAND_PREFIX_RE = /^[!;]([A-Za-z][^\s]*)(?:\s+([\s\S]*))?$/;
const TH_WORD_RE = /^th(\d+)$/;
const CWLTH_WORD_RE = /^cwlth(\d+)$/;

const COMMAND_SPECS = [
  { name: "ping", aliases: [], access: "public", description: "Check if the bot is alive" },
  { name: "help", aliases: [], access: "public", description: "Show public commands" },
  { name: "cwl", aliases: [], access: "public", description: "Show CWL rules and info" },
  { name: "clans", aliases: [], access: "public", description: "Show Nations clans info" },
  { name: "guide", aliases: [], access: "public", description: "Show member guide" },
  { name: "bonus", aliases: [], access: "public", description: "Show CWL bonus rules" },
  { name: "fwa", aliases: [], access: "public", description: "Show FWA basics" },
  { name: "links", aliases: ["base", "bases"], access: "public", description: "Show all FWA base links" },
  { name: "th", aliases: [], access: "public", description: "Show one Town Hall base link" },
  { name: "cwlclans", aliases: [], access: "public", description: "Show CWL clan list and spots" },
  { name: "admin", aliases: [], access: "admin", description: "List admin commands" },
  { name: "status", aliases: [], access: "admin", description: "Show bot health and connections" },
  { name: "addclan", aliases: [], access: "admin", description: "Add CWL clans to the list" },
  { name: "removeclan", aliases: [], access: "admin", description: "Remove CWL clans from the list" },
  { name: "cwlstarted", aliases: [], access: "admin", description: "Mark clan(s) as CWL started" },
  { name: "cwlnotstarted", aliases: [], access: "admin", description: "Mark clan(s) as CWL not started" },
  { name: "cwlth", aliases: [], access: "admin", description: "Set Master 1 Town Hall level" },
  { name: "settext", aliases: [], access: "admin", description: "Update a bot text" },
  { name: "setlink", aliases: [], access: "admin", description: "Add or update a base link" },
  { name: "newcmd", aliases: [], access: "admin", description: "Create a new custom command (with preview)" },
  { name: "editcmd", aliases: [], access: "admin", description: "Edit an existing command interactively" },
  { name: "set", aliases: [], access: "admin", description: "Set target value during !editcmd" },
  { name: "confirm", aliases: [], access: "admin", description: "Confirm a pending !newcmd or !editcmd" },
  { name: "cancel", aliases: [], access: "admin", description: "Cancel a pending !newcmd or !editcmd" },
  { name: "checkweight", aliases: [], access: "admin", description: "Check Master 1 war weight list" },
];

function buildAliasMap() {
  const map = new Map();
  for (const spec of COMMAND_SPECS) {
    map.set(spec.name, spec);
    for (const alias of spec.aliases) {
      map.set(alias, spec);
    }
  }
  return map;
}

const ALIAS_MAP = buildAliasMap();

// Parses "!cmd args" or ";cmd args" per SPECS S1. Returns null if not a command.
function parseCommand(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  const match = COMMAND_PREFIX_RE.exec(text);
  if (!match) return null;

  const word = match[1].toLowerCase();
  const argsText = match[2] || "";

  let canonical = word;
  let inlineArg = null;

  const thMatch = TH_WORD_RE.exec(word);
  if (thMatch) {
    canonical = "th";
    inlineArg = thMatch[1];
  } else {
    const cwlthMatch = CWLTH_WORD_RE.exec(word);
    if (cwlthMatch) {
      canonical = "cwlth";
      inlineArg = cwlthMatch[1];
    }
  }

  return {
    word,
    canonical,
    rawCommand: `!${word}`,
    inlineArg,
    argsText,
  };
}

function formatAdminList() {
  const lines = ["Admin commands:"];
  for (const spec of COMMAND_SPECS) {
    if (spec.access !== "admin") continue;
    const label = spec.name === "cwlth" ? "!cwlth<level>" : `!${spec.name}`;
    lines.push(`  ${label} - ${spec.description}`);
  }
  return lines.join("\n");
}

function createRouter({
  botUserNo,
  permissions,
  texts,
  logger,
  handlers = {},
  hasSentMsgTid,
  consumeCooldown,
  tryHandleWizardNumeric,
}) {
  function defaultHandler(name) {
    return handlers[name] || (async () => `${name} is not set up yet.`);
  }

  async function resolveReply(parsed, message) {
    const spec = ALIAS_MAP.get(parsed.canonical);
    if (!spec) {
      const customReply =
        typeof texts.getCustomCommand === "function" ? texts.getCustomCommand(parsed.word) : null;
      if (typeof customReply === "string" && customReply.length > 0) {
        return { commandKey: parsed.word, reply: customReply };
      }
      return { commandKey: parsed.word, reply: texts.getUnknownCommandReply(parsed.rawCommand) };
    }

    // Security invariant: check BAND user number before any admin work happens.
    if (spec.access === "admin" && !permissions.isAdmin(message.userNo)) {
      logger.warn(`Refused admin command !${spec.name} from non-admin user ${String(message.userNo)}`);
      return { commandKey: spec.name, reply: texts.getUnavailableCommandReply() };
    }

    if (spec.access === "admin") {
      logger.info(`Admin command !${spec.name} invoked by user ${message.userNo}`);
    }

    switch (spec.name) {
      case "ping":
        return { commandKey: "ping", reply: "Pong! Bot is alive 🟢" };
      case "help":
      case "cwl":
      case "clans":
      case "guide":
      case "bonus":
      case "fwa":
        return { commandKey: spec.name, reply: texts.getText(spec.name) };
      case "links":
        return { commandKey: "links", reply: texts.getAllLinksReply() };
      case "th": {
        const levelArg = parsed.inlineArg !== null ? parsed.inlineArg : parsed.argsText;
        return { commandKey: "th", reply: texts.getSingleLinkReply(levelArg) };
      }
      case "admin":
        return { commandKey: "admin", reply: formatAdminList() };
      case "cwlth": {
        const levelArg = parsed.inlineArg !== null ? parsed.inlineArg : parsed.argsText;
        const fn = defaultHandler("cwlth");
        return { commandKey: "cwlth", reply: await fn({ ...message, argsText: levelArg, parsed }) };
      }
      default: {
        const fn = defaultHandler(spec.name);
        return { commandKey: spec.name, reply: await fn({ ...message, argsText: parsed.argsText, parsed }) };
      }
    }
  }

  async function handleMessage(message, sendFn) {
    if (!message || message.type !== "chat") return false;
    if (message.userNo === botUserNo) return false;
    if (typeof hasSentMsgTid === "function" && hasSentMsgTid(message.msgTid)) return false;

    if (
      typeof tryHandleWizardNumeric === "function" &&
      permissions.isAdmin(message.userNo)
    ) {
      const wizardReply = await tryHandleWizardNumeric(message);
      if (typeof wizardReply === "string" && wizardReply.length > 0) {
        sendFn(message.channelId, wizardReply, {
          userNo: message.userNo,
          command: "editcmd",
          cooldownChecked: false,
        });
        return true;
      }
    }

    const parsed = parseCommand(message.text);
    if (!parsed) return false;

    const spec = ALIAS_MAP.get(parsed.canonical);
    const commandKey = spec ? spec.name : parsed.word;
    const cooldownChecked = typeof consumeCooldown === "function";
    if (cooldownChecked && !consumeCooldown(message.userNo, commandKey)) {
      return false;
    }

    const { reply } = await resolveReply(parsed, message);
    if (typeof reply === "string" && reply.length > 0) {
      sendFn(message.channelId, reply, {
        userNo: message.userNo,
        command: commandKey,
        cooldownChecked,
      });
    }
    return true;
  }

  return {
    COMMAND_SPECS,
    parseCommand,
    handleMessage,
  };
}

module.exports = {
  COMMAND_SPECS,
  parseCommand,
  formatAdminList,
  createRouter,
};
