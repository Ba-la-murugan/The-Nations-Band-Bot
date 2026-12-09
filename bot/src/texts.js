// Resolves, validates, and persists static/saved bot texts and FWA base links (SPECS S2, S10, DEC-11).

const { StoreUnavailableError } = require("./store");

const DIGITS_RE = /^\d+$/;
const MAX_TEXT_LENGTH = 2000;
const MAX_LINK_LENGTH = 300;
const MIN_TH_LEVEL = 8;
const MAX_TH_LEVEL = 30;
const COC_LINK_PREFIX = "https://link.clashofclans.com/";
const EDITABLE_TEXT_NAMES = Object.freeze(["help", "cwl", "cwlrules", "clans", "bonus", "fwa"]);
const EDITABLE_TEXT_SET = new Set(EDITABLE_TEXT_NAMES);
const NON_LINEBREAK_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const CUSTOM_COMMAND_NAME_RE = /^[a-z0-9_]{1,32}$/;
const STORE_UNAVAILABLE_REPLY = "Nothing was saved: database is not available right now.";

function normalizeText(value) {
  if (Array.isArray(value)) return value.join("\n");
  return typeof value === "string" ? value : "";
}

function splitFirstToken(argsText) {
  const rawArgs = typeof argsText === "string" ? argsText : "";
  if (!rawArgs.trim()) return null;
  const match = /^\s*([^\s]+)(?:[ \t]+([\s\S]*)|\r?\n([\s\S]*))?$/.exec(rawArgs);
  if (!match) return null;
  const rest = match[2] !== undefined ? match[2] : match[3] || "";
  return { token: match[1], rest };
}

function validateClashLink(link) {
  if (typeof link !== "string") {
    return `Invalid link: must start with ${COC_LINK_PREFIX}. Nothing was saved.`;
  }
  if (/\s/.test(link)) {
    return "Invalid link: links cannot contain spaces. Nothing was saved.";
  }
  if (CONTROL_CHARS_RE.test(link)) {
    return "Invalid link: links cannot contain control characters. Nothing was saved.";
  }
  if (link.length > MAX_LINK_LENGTH) {
    return `Invalid link: too long (${link.length} chars; max ${MAX_LINK_LENGTH}). Nothing was saved.`;
  }
  if (!link.startsWith(COC_LINK_PREFIX)) {
    return `Invalid link: must start with ${COC_LINK_PREFIX}. Nothing was saved.`;
  }
  try {
    const parsed = new URL(link);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "link.clashofclans.com" ||
      (parsed.pathname.length <= 1 && parsed.search.length <= 1)
    ) {
      return `Invalid link: must be a full ${COC_LINK_PREFIX} link. Nothing was saved.`;
    }
  } catch {
    return `Invalid link: must be a valid ${COC_LINK_PREFIX} URL. Nothing was saved.`;
  }
  return null;
}

function isValidOverrideEntry(name, value) {
  if (typeof name !== "string" || typeof value !== "string") return false;
  if (EDITABLE_TEXT_SET.has(name)) {
    const normalized = value.replace(/\r\n/g, "\n");
    return (
      normalized.trim().length > 0 &&
      normalized.length <= MAX_TEXT_LENGTH &&
      !normalized.includes("\r") &&
      !NON_LINEBREAK_CONTROL_RE.test(normalized)
    );
  }
  const match = /^th(\d+)$/.exec(name);
  if (match) {
    const level = Number(match[1]);
    return (
      Number.isSafeInteger(level) &&
      level >= MIN_TH_LEVEL &&
      level <= MAX_TH_LEVEL &&
      validateClashLink(value) === null
    );
  }
  return false;
}

function isValidCustomCommandEntry(name, value) {
  if (typeof name !== "string" || typeof value !== "string") return false;
  if (!CUSTOM_COMMAND_NAME_RE.test(name)) return false;
  const normalized = value.replace(/\r\n/g, "\n");
  return (
    normalized.trim().length > 0 &&
    normalized.length <= MAX_TEXT_LENGTH &&
    !normalized.includes("\r") &&
    !NON_LINEBREAK_CONTROL_RE.test(normalized)
  );
}

function createTexts(commandsData, deps = {}) {
  const defaultResponses = commandsData.responses || {};
  const defaultBaseLinks = commandsData.baseLinks || {};
  const store = deps.store || null;
  const logger = deps.logger || require("./logger");
  const nowFn = deps.now || Date.now;
  const overrides = new Map();
  const customCommands = new Map();

  const SETTEXT_USAGE = [
    `Usage: !settext <name> <text|default>`,
    `Names: ${EDITABLE_TEXT_NAMES.join(", ")}`,
  ].join("\n");

  const SETLINK_USAGE = `Usage: !setlink th<level> <link|default>`;

  function setOverride(name, value) {
    if (value === null || value === undefined) {
      overrides.delete(name);
      return true;
    }
    if (!isValidOverrideEntry(name, value)) {
      logger.warn(`Ignored invalid stored override '${String(name).replace(CONTROL_CHARS_RE, "")}'.`);
      return false;
    }
    const stored = EDITABLE_TEXT_SET.has(name) ? value.replace(/\r\n/g, "\n") : value;
    overrides.set(name, stored);
    return true;
  }

  function loadSavedOverrides(savedEntries = [], options = {}) {
    if (options && options.replace === true) {
      overrides.clear();
    }
    let loaded = 0;
    if (!Array.isArray(savedEntries)) return loaded;
    for (const entry of savedEntries) {
      if (entry && typeof entry.name === "string" && typeof entry.value === "string") {
        if (setOverride(entry.name, entry.value)) {
          loaded += 1;
        }
      }
    }
    return loaded;
  }

  function loadCustomCommands(entries = [], options = {}) {
    if (options && options.replace === true) {
      customCommands.clear();
    }
    let loaded = 0;
    if (!Array.isArray(entries)) return loaded;
    for (const entry of entries) {
      if (entry && typeof entry.name === "string" && typeof entry.value === "string") {
        if (isValidCustomCommandEntry(entry.name, entry.value)) {
          customCommands.set(entry.name, entry.value.replace(/\r\n/g, "\n"));
          loaded += 1;
        } else {
          logger.warn(
            `Ignored invalid custom command '${String(entry.name).replace(CONTROL_CHARS_RE, "")}'.`
          );
        }
      }
    }
    return loaded;
  }

  function getCustomCommand(name) {
    if (typeof name !== "string") return null;
    return customCommands.has(name) ? customCommands.get(name) : null;
  }

  function listCustomCommandNames() {
    return Array.from(customCommands.keys()).sort();
  }

  function setCustomCommand(name, value) {
    if (!isValidCustomCommandEntry(name, value)) return false;
    customCommands.set(name, value.replace(/\r\n/g, "\n"));
    return true;
  }

  function renameCustomCommand(oldName, newName) {
    if (!customCommands.has(oldName) || !CUSTOM_COMMAND_NAME_RE.test(newName)) return false;
    const val = customCommands.get(oldName);
    customCommands.delete(oldName);
    customCommands.set(newName, val);
    return true;
  }

  function getDefaultEntries() {
    const entries = [];
    for (const name of EDITABLE_TEXT_NAMES) {
      const value = normalizeText(defaultResponses[name]);
      if (value.length > 0) {
        entries.push({ name, value });
      }
    }
    for (const [levelKey, link] of Object.entries(defaultBaseLinks)) {
      const level = Number(levelKey);
      if (Number.isSafeInteger(level) && typeof link === "string" && link.length > 0) {
        entries.push({ name: `th${level}`, value: link });
      }
    }
    return entries;
  }

  function getText(name) {
    if (overrides.has(name)) return overrides.get(name);
    return normalizeText(defaultResponses[name]);
  }

  function getTemplate(name) {
    return normalizeText(defaultResponses[name]);
  }

  function getBaseLinksMap() {
    const merged = new Map();
    for (const [levelKey, link] of Object.entries(defaultBaseLinks)) {
      const level = Number(levelKey);
      if (Number.isSafeInteger(level)) merged.set(level, link);
    }
    for (const [key, val] of overrides.entries()) {
      const match = /^th(\d+)$/.exec(key);
      if (match) {
        const level = Number(match[1]);
        if (Number.isSafeInteger(level) && level >= MIN_TH_LEVEL && level <= MAX_TH_LEVEL) {
          merged.set(level, val);
        }
      }
    }
    return merged;
  }

  function getSortedLevels(linksMap) {
    return Array.from(linksMap.keys()).sort((a, b) => b - a);
  }

  function formatInvalidTh(linksMap) {
    const levels = getSortedLevels(linksMap);
    const range =
      levels.length > 0 ? `TH${levels[levels.length - 1]} to TH${levels[0]}` : "none";
    const template = getTemplate("invalidTh");
    return template.replaceAll("{range}", range);
  }

  function getAllLinksReply() {
    const linksMap = getBaseLinksMap();
    const levels = getSortedLevels(linksMap);
    const header = getTemplate("linksHeader");
    const lineFormat = getTemplate("thListFormat");

    const lines = [header, ""];
    for (let i = 0; i < levels.length; i += 1) {
      const level = levels[i];
      lines.push(lineFormat.replaceAll("{level}", String(level)));
      lines.push(linksMap.get(level));
      if (i < levels.length - 1) {
        lines.push("");
      }
    }
    const footer = getTemplate("linksFooter");
    if (footer) {
      lines.push("", footer);
    }
    return lines.join("\n");
  }

  function getSingleLinkReply(rawLevel) {
    const linksMap = getBaseLinksMap();
    const trimmed = typeof rawLevel === "string" ? rawLevel.trim() : "";
    if (!DIGITS_RE.test(trimmed)) {
      return formatInvalidTh(linksMap);
    }
    const level = Number(trimmed);
    const link = linksMap.get(level);
    if (!link) {
      return formatInvalidTh(linksMap);
    }
    return getTemplate("thSingleFormat")
      .replaceAll("{level}", String(level))
      .replaceAll("{link}", link);
  }

  function getUnknownCommandReply(cmd) {
    const clean = String(cmd || "").replace(/[\r\n\u0000-\u001f\u007f]/g, "").trim();
    const bounded = clean.length > 32 ? `${clean.slice(0, 32)}...` : clean;
    return getTemplate("unknownCommand").replaceAll("{cmd}", bounded);
  }

  function getUnavailableCommandReply() {
    return (
      getTemplate("unavailableCommand") ||
      "Unavailable command. Use !help for list of commands."
    );
  }

  async function persistOverride({ key, value, userNo, changeKind, logMessage, successReply }) {
    try {
      if (value === null) {
        await store.deleteText(key, userNo, nowFn(), changeKind);
      } else {
        await store.setText(key, value, userNo, nowFn(), changeKind);
      }
      setOverride(key, value);
      logger.info(logMessage);
      return successReply;
    } catch (err) {
      if (err instanceof StoreUnavailableError) {
        return STORE_UNAVAILABLE_REPLY;
      }
      throw err;
    }
  }

  async function handleSetText({ argsText, userNo }) {
    const parsedArgs = splitFirstToken(argsText);
    if (!parsedArgs) {
      return SETTEXT_USAGE;
    }

    const name = parsedArgs.token.toLowerCase();
    if (!EDITABLE_TEXT_SET.has(name)) {
      return `Unknown text name.\n${SETTEXT_USAGE}`;
    }

    const normalizedValue = parsedArgs.rest.replace(/\r\n/g, "\n");
    if (normalizedValue.trim().length === 0) {
      return "Text cannot be empty. Nothing was saved.";
    }

    if (normalizedValue.trim().toLowerCase() === "default") {
      return persistOverride({
        key: name,
        value: null,
        userNo,
        changeKind: "reset_text",
        logMessage: `Admin ${userNo} reset text '${name}' to default.`,
        successReply: `Back to the starting text: ${name}`,
      });
    }

    if (normalizedValue.length > MAX_TEXT_LENGTH) {
      return `Text is too long (${normalizedValue.length} chars; max ${MAX_TEXT_LENGTH}). Nothing was saved.`;
    }
    if (normalizedValue.includes("\r") || NON_LINEBREAK_CONTROL_RE.test(normalizedValue)) {
      return "Text contains unsupported control characters (only line breaks are allowed). Nothing was saved.";
    }

    return persistOverride({
      key: name,
      value: normalizedValue,
      userNo,
      changeKind: "set_text",
      logMessage: `Admin ${userNo} updated text '${name}'.`,
      successReply: `Saved: ${name}`,
    });
  }

  async function handleSetLink({ argsText, userNo }) {
    const parsedArgs = splitFirstToken(argsText);
    if (!parsedArgs) {
      return SETLINK_USAGE;
    }

    const targetMatch = /^th(\d+)$/.exec(parsedArgs.token.toLowerCase());
    if (!targetMatch) {
      return `Invalid Town Hall level. Use th<level> with a whole number from ${MIN_TH_LEVEL} to ${MAX_TH_LEVEL}.\n${SETLINK_USAGE}`;
    }

    const level = Number(targetMatch[1]);
    if (!Number.isInteger(level) || level < MIN_TH_LEVEL || level > MAX_TH_LEVEL) {
      return `Invalid Town Hall level (TH${level}). Level must be a whole number from ${MIN_TH_LEVEL} to ${MAX_TH_LEVEL}.`;
    }

    const trimmedValue = parsedArgs.rest.trim();
    if (!trimmedValue) {
      return `Missing link or 'default'.\n${SETLINK_USAGE}`;
    }

    const key = `th${level}`;
    if (trimmedValue.toLowerCase() === "default") {
      const hasStartingLink = Object.prototype.hasOwnProperty.call(defaultBaseLinks, String(level));
      return persistOverride({
        key,
        value: null,
        userNo,
        changeKind: "reset_link",
        logMessage: `Admin ${userNo} reset base link '${key}' to default.`,
        successReply: hasStartingLink
          ? `Back to the starting TH${level} link.`
          : `Removed the saved TH${level} link.`,
      });
    }

    const linkError = validateClashLink(trimmedValue);
    if (linkError) {
      return linkError;
    }

    return persistOverride({
      key,
      value: trimmedValue,
      userNo,
      changeKind: "set_link",
      logMessage: `Admin ${userNo} updated base link '${key}'.`,
      successReply: `Saved the TH${level} link.`,
    });
  }

  return {
    getText,
    getTemplate,
    setOverride,
    loadSavedOverrides,
    loadCustomCommands,
    getCustomCommand,
    listCustomCommandNames,
    setCustomCommand,
    renameCustomCommand,
    getDefaultEntries,
    getAllLinksReply,
    getSingleLinkReply,
    getUnknownCommandReply,
    getUnavailableCommandReply,
    handleSetText,
    handleSetLink,
  };
}

module.exports = {
  createTexts,
  validateClashLink,
  isValidOverrideEntry,
  isValidCustomCommandEntry,
};
