// Interactive admin wizard for !newcmd and !editcmd (preview + !confirm / !cancel).
// Tracks pending state per (channelId, userNo) with a 5-minute auto-expiry.
// No delete option in BAND chat (deletes remain website-only).

const { StoreUnavailableError } = require("./store");
const { isValidCustomCommandEntry } = require("./texts");

const WIZARD_TTL_MS = 5 * 60 * 1000;
const MAX_WIZARD_SESSIONS = 100;
const MAX_TEXT_LENGTH = 2000;
const CUSTOM_NAME_RE = /^[a-z0-9_]{1,32}$/;
const NON_LINEBREAK_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const NUMBER_CMD_RE = /^[!;](\d+)$/;
const USER_NO_RE = /^\d{1,15}$/;
const EDITABLE_BUILTIN_NAMES = Object.freeze(["help", "cwl", "cwlrules", "clans", "bonus", "fwa"]);

function normalizeCommandName(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^[!;]+/, "").toLowerCase();
}

function splitFirstToken(argsText) {
  const raw = typeof argsText === "string" ? argsText : "";
  if (!raw.trim()) return null;
  const match = /^\s*([^\s]+)(?:[ \t]+([\s\S]*)|\r?\n([\s\S]*))?$/.exec(raw);
  if (!match) return null;
  const rest = match[2] !== undefined ? match[2] : match[3] || "";
  return { token: match[1], rest };
}

function validateReplyText(raw) {
  if (typeof raw !== "string") return { ok: false, error: "Reply text cannot be empty." };
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return { ok: false, error: "Reply text cannot be empty." };
  if (normalized.length > MAX_TEXT_LENGTH) {
    return {
      ok: false,
      error: `Reply text is too long (${normalized.length} chars; max ${MAX_TEXT_LENGTH}).`,
    };
  }
  if (normalized.includes("\r") || NON_LINEBREAK_CONTROL_RE.test(normalized)) {
    return { ok: false, error: "Reply text cannot contain control characters." };
  }
  return { ok: true, value: normalized };
}

function createCommandWizard({
  store,
  texts,
  permissions = null,
  botUserNo = null,
  reservedNames = new Set(),
  logger,
  now = Date.now,
}) {
  const log = logger || require("./logger");
  const sessions = new Map(); // `${channelId}:${userNo}` -> session

  function sessionKey(channelId, userNo) {
    return `${String(channelId)}:${String(userNo)}`;
  }

  function getSession(channelId, userNo) {
    const key = sessionKey(channelId, userNo);
    const session = sessions.get(key);
    if (!session) return null;
    if (now() - session.updatedAt > WIZARD_TTL_MS) {
      sessions.delete(key);
      return null;
    }
    return session;
  }

  function setSession(channelId, userNo, data) {
    const currentNow = now();
    for (const [k, v] of sessions.entries()) {
      if (currentNow - v.updatedAt > WIZARD_TTL_MS) {
        sessions.delete(k);
      }
    }
    const key = sessionKey(channelId, userNo);
    if (!sessions.has(key) && sessions.size >= MAX_WIZARD_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey !== undefined) sessions.delete(oldestKey);
    }
    sessions.set(key, { ...data, updatedAt: currentNow });
  }

  function clearSession(channelId, userNo) {
    sessions.delete(sessionKey(channelId, userNo));
  }

  function isReserved(name) {
    if (reservedNames.has(name)) return true;
    if (/^th\d+$/.test(name) || /^cwlth\d+$/.test(name)) return true;
    return false;
  }

  function formatPreview(actionLabel, cmdName, replyText) {
    return [
      `Preview (${actionLabel}):`,
      `Command: !${cmdName}`,
      "Reply:",
      replyText,
      "",
      "Reply !confirm to save or !cancel to abort (expires in 5 min).",
    ].join("\n");
  }

  async function handleNewCmd({ channelId, userNo, argsText }) {
    const parsed = splitFirstToken(argsText);
    if (!parsed || !parsed.rest.trim()) {
      return "Usage: !newcmd <name> <response text>\nExample: !newcmd discord Join our Discord!";
    }
    const name = normalizeCommandName(parsed.token);
    if (!CUSTOM_NAME_RE.test(name)) {
      return "Invalid command name: use 1-32 lowercase letters, numbers, or underscores (no spaces).";
    }
    if (isReserved(name)) {
      return `Built-in command !${name} cannot be replaced. Use !editcmd to edit built-in texts.`;
    }
    if (texts.getCustomCommand(name) !== null) {
      return `Command !${name} already exists. Use !editcmd to change it.`;
    }
    const textCheck = validateReplyText(parsed.rest);
    if (!textCheck.ok) return textCheck.error;

    setSession(channelId, userNo, {
      step: "confirm",
      kind: "new_command",
      name,
      value: textCheck.value,
    });
    return formatPreview("new command", name, textCheck.value);
  }

  async function handleEditCmd({ channelId, userNo }) {
    const items = [];
    for (const name of EDITABLE_BUILTIN_NAMES) {
      items.push({ kind: "builtin_text", name });
    }
    const customNames =
      typeof texts.listCustomCommandNames === "function" ? texts.listCustomCommandNames() : [];
    for (const name of customNames) {
      items.push({ kind: "custom_command", name });
    }

    setSession(channelId, userNo, {
      step: "pick_command",
      items,
    });

    const lines = ["Editable commands:"];
    for (let i = 0; i < items.length; i += 1) {
      const tag = items[i].kind === "builtin_text" ? "(built-in text)" : "(custom)";
      lines.push(`  ${i + 1}. !${items[i].name} ${tag}`);
    }
    lines.push("", "Reply with !<number> to pick a command, or !cancel to abort.");
    return lines.join("\n");
  }

  async function handleNumberOption({ channelId, userNo, number }) {
    const session = getSession(channelId, userNo);
    if (!session) return null;

    if (session.step === "pick_command") {
      if (number < 1 || number > session.items.length) {
        return `Please choose a number between 1 and ${session.items.length}, or reply !cancel.`;
      }
      const chosen = session.items[number - 1];
      if (chosen.kind === "builtin_text") {
        setSession(channelId, userNo, {
          step: "await_set",
          kind: "edit_builtin_text",
          name: chosen.name,
        });
        return [
          `Editing !${chosen.name} (built-in text — name is fixed).`,
          "Reply with: !set <new text>",
          "Or reply !cancel to abort.",
        ].join("\n");
      }

      setSession(channelId, userNo, {
        step: "pick_field",
        name: chosen.name,
      });
      return [
        `Editing custom command !${chosen.name}. What do you want to change?`,
        "  1. Command name (prefix)",
        "  2. Command text",
        "",
        "Reply with !1 or !2 (or !cancel to abort).",
      ].join("\n");
    }

    if (session.step === "pick_field") {
      if (number === 1) {
        setSession(channelId, userNo, {
          step: "await_set",
          kind: "rename_custom_command",
          oldName: session.name,
        });
        return `Send the new command name with: !set <new_name>\n(or !cancel to abort)`;
      }
      if (number === 2) {
        setSession(channelId, userNo, {
          step: "await_set",
          kind: "edit_custom_text",
          name: session.name,
        });
        return `Send the new reply text for !${session.name} with: !set <new text>\n(or !cancel to abort)`;
      }
      return "Please reply with !1 (command name) or !2 (command text), or !cancel.";
    }

    return null;
  }

  async function handleSet({ channelId, userNo, argsText }) {
    const session = getSession(channelId, userNo);
    if (!session || session.step !== "await_set") {
      return "No active edit waiting for !set. Start with !editcmd first.";
    }

    if (session.kind === "rename_custom_command") {
      const newName = normalizeCommandName(argsText);
      if (!CUSTOM_NAME_RE.test(newName)) {
        return "Invalid command name: use 1-32 lowercase letters, numbers, or underscores (no spaces).";
      }
      if (newName === session.oldName) {
        return `Command is already named !${newName}. Send a different name or !cancel.`;
      }
      if (isReserved(newName)) {
        return `Cannot rename to !${newName}: that is a built-in command.`;
      }
      if (texts.getCustomCommand(newName) !== null) {
        return `Command !${newName} already exists. Choose a different name or !cancel.`;
      }
      const currentText = texts.getCustomCommand(session.oldName) || "";
      setSession(channelId, userNo, {
        step: "confirm",
        kind: "rename_custom_command",
        oldName: session.oldName,
        newName,
        value: currentText,
      });
      return formatPreview(`rename !${session.oldName} -> !${newName}`, newName, currentText);
    }

    const textCheck = validateReplyText(argsText);
    if (!textCheck.ok) return textCheck.error;

    setSession(channelId, userNo, {
      step: "confirm",
      kind: session.kind,
      name: session.name,
      value: textCheck.value,
    });
    return formatPreview("edit !" + session.name, session.name, textCheck.value);
  }

  async function handleSetAdmin({ channelId, userNo, argsText, mentionUserNos }) {
    const mentions = Array.isArray(mentionUserNos)
      ? mentionUserNos.filter((n) => typeof n === "number" && Number.isSafeInteger(n) && n > 0)
      : [];

    let targetUserNo = null;
    if (mentions.length > 1) {
      return "Please mention only one user at a time.\nUsage: !setadmin @user (or !setadmin <user_no>)";
    }
    if (mentions.length === 1) {
      targetUserNo = mentions[0];
    } else {
      const trimmed = typeof argsText === "string" ? argsText.trim() : "";
      if (USER_NO_RE.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          targetUserNo = parsed;
        }
      }
    }

    if (targetUserNo === null) {
      return "Usage: !setadmin @user (or !setadmin <user_no>)\nMention one user in chat so the bot can read their BAND user ID.";
    }
    if (botUserNo && targetUserNo === botUserNo) {
      return "Cannot add the bot account itself as an admin.";
    }
    if (permissions && typeof permissions.isAdmin === "function" && permissions.isAdmin(targetUserNo)) {
      return `User ${targetUserNo} is already an admin.`;
    }

    setSession(channelId, userNo, {
      step: "confirm",
      kind: "add_admin",
      targetUserNo,
    });
    return [
      "Preview (add admin):",
      `BAND User ID: ${targetUserNo}`,
      "",
      "Reply !confirm to grant admin access or !cancel to abort (expires in 5 min).",
    ].join("\n");
  }

  async function handleConfirm({ channelId, userNo }) {
    const session = getSession(channelId, userNo);
    if (!session || session.step !== "confirm") {
      return "Nothing to confirm. Start with !newcmd, !editcmd, or !setadmin.";
    }
    if (!store || !store.isConfigured()) {
      clearSession(channelId, userNo);
      return "Nothing was saved: database is not available right now.";
    }

    try {
      if (session.kind === "add_admin") {
        await store.addAdmin(session.targetUserNo, userNo, now());
        if (permissions && typeof permissions.addDynamicAdmin === "function") {
          permissions.addDynamicAdmin(session.targetUserNo);
        }
        clearSession(channelId, userNo);
        log.info(`Admin ${userNo} added admin ${session.targetUserNo}.`);
        return `Added admin: ${session.targetUserNo}. They can now use !admin commands.`;
      }
      if (session.kind === "new_command" || session.kind === "edit_custom_text") {
        if (!isValidCustomCommandEntry(session.name, session.value)) {
          clearSession(channelId, userNo);
          return "Invalid command data. Nothing was saved.";
        }
        await store.upsertCommand(session.name, session.value, userNo, now());
        texts.setCustomCommand(session.name, session.value);
        clearSession(channelId, userNo);
        log.info(`Admin ${userNo} saved custom command !${session.name}.`);
        return `Saved !${session.name} to the database.`;
      }

      if (session.kind === "rename_custom_command") {
        const renamed = await store.renameCommand(session.oldName, session.newName, userNo, now());
        if (renamed === false) {
          clearSession(channelId, userNo);
          return `Command !${session.oldName} no longer exists. Nothing was saved.`;
        }
        texts.renameCustomCommand(session.oldName, session.newName);
        clearSession(channelId, userNo);
        log.info(`Admin ${userNo} renamed custom command !${session.oldName} -> !${session.newName}.`);
        return `Renamed !${session.oldName} to !${session.newName} in the database.`;
      }

      if (session.kind === "edit_builtin_text") {
        await store.setText(session.name, session.value, userNo, now(), "set_text");
        texts.setOverride(session.name, session.value);
        clearSession(channelId, userNo);
        log.info(`Admin ${userNo} updated built-in text !${session.name} via !editcmd.`);
        return `Saved the new !${session.name} text to the database.`;
      }
    } catch (err) {
      if (err instanceof StoreUnavailableError) {
        return "Nothing was saved: database is not available right now.";
      }
      log.warn("Command wizard save failed:", err && err.message ? err.message : String(err));
      return "Nothing was saved due to an unexpected error.";
    }

    clearSession(channelId, userNo);
    return "Nothing to confirm.";
  }

  async function handleCancel({ channelId, userNo }) {
    const had = getSession(channelId, userNo) !== null;
    clearSession(channelId, userNo);
    return had ? "Cancelled." : "Nothing active to cancel.";
  }

  // Handles numeric replies like "!1" or "!2" ONLY when the admin has an active wizard session.
  async function tryHandleNumericReply(message) {
    if (!message || typeof message.text !== "string") return null;
    const match = NUMBER_CMD_RE.exec(message.text.trim());
    if (!match) return null;
    const session = getSession(message.channelId, message.userNo);
    if (!session) return null;
    const num = Number(match[1]);
    if (!Number.isSafeInteger(num)) return null;
    return handleNumberOption({ channelId: message.channelId, userNo: message.userNo, number: num });
  }

  return {
    handleNewCmd,
    handleEditCmd,
    handleSetAdmin,
    handleSet,
    handleConfirm,
    handleCancel,
    tryHandleNumericReply,
  };
}

module.exports = {
  WIZARD_TTL_MS,
  createCommandWizard,
};
