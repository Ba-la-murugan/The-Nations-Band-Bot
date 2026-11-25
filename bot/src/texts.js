// Resolves, validates, and persists static/saved bot texts and FWA base links (SPECS S2, S10, DEC-11).

const { StoreUnavailableError } = require("./store");

const DIGITS_RE = /^\d+$/;
const MAX_TEXT_LENGTH = 2000;
const EDITABLE_TEXT_NAMES = Object.freeze(["help", "cwl", "clans", "guide", "bonus", "fwa"]);
const EDITABLE_TEXT_SET = new Set(EDITABLE_TEXT_NAMES);
const NON_LINEBREAK_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f]/;

function normalizeText(value) {
  if (Array.isArray(value)) return value.join("\n");
  return typeof value === "string" ? value : "";
}

function createTexts(commandsData, deps = {}) {
  const defaultResponses = commandsData.responses || {};
  const defaultBaseLinks = commandsData.baseLinks || {};
  const store = deps.store || null;
  const logger = deps.logger || require("./logger");
  const nowFn = deps.now || Date.now;
  const overrides = new Map();

  const SETTEXT_USAGE = [
    `Usage: !settext <name> <text|default>`,
    `Names: ${EDITABLE_TEXT_NAMES.join(", ")}`,
  ].join("\n");

  function setOverride(name, value) {
    if (value === null || value === undefined) {
      overrides.delete(name);
    } else {
      overrides.set(name, value);
    }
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
        merged.set(Number(match[1]), val);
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
    for (const level of levels) {
      lines.push(lineFormat.replaceAll("{level}", String(level)));
      lines.push(linksMap.get(level));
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
    return getTemplate("unknownCommand").replaceAll("{cmd}", cmd);
  }

  function getUnavailableCommandReply() {
    return (
      getTemplate("unavailableCommand") ||
      "Unavailable command. Use !help for list of commands."
    );
  }

  async function handleSetText({ argsText, userNo }) {
    const rawArgs = typeof argsText === "string" ? argsText : "";
    if (!rawArgs.trim()) {
      return SETTEXT_USAGE;
    }

    const parsedArgs = /^\s*([^\s]+)(?:[ \t]+([\s\S]*)|\r?\n([\s\S]*))?$/.exec(rawArgs);
    const name = parsedArgs ? parsedArgs[1].toLowerCase() : "";
    const rawValue = parsedArgs ? (parsedArgs[2] !== undefined ? parsedArgs[2] : parsedArgs[3] || "") : "";

    if (!EDITABLE_TEXT_SET.has(name)) {
      return `Unknown text name.\n${SETTEXT_USAGE}`;
    }

    const normalizedValue = rawValue.replace(/\r\n/g, "\n");
    if (normalizedValue.trim().length === 0) {
      return "Text cannot be empty. Nothing was saved.";
    }

    if (normalizedValue.trim().toLowerCase() === "default") {
      try {
        await store.deleteText(name, userNo, nowFn(), "reset_text");
        setOverride(name, null);
        logger.info(`Admin ${userNo} reset text '${name}' to default.`);
      } catch (err) {
        if (err instanceof StoreUnavailableError) {
          return "Nothing was saved: database is not available right now.";
        }
        throw err;
      }
      return `Back to the starting text: ${name}`;
    }

    if (normalizedValue.length > MAX_TEXT_LENGTH) {
      return `Text is too long (${normalizedValue.length} chars; max ${MAX_TEXT_LENGTH}). Nothing was saved.`;
    }
    if (normalizedValue.includes("\r") || NON_LINEBREAK_CONTROL_RE.test(normalizedValue)) {
      return "Text contains unsupported control characters (only line breaks are allowed). Nothing was saved.";
    }

    try {
      await store.setText(name, normalizedValue, userNo, nowFn(), "set_text");
      setOverride(name, normalizedValue);
      logger.info(`Admin ${userNo} updated text '${name}'.`);
    } catch (err) {
      if (err instanceof StoreUnavailableError) {
        return "Nothing was saved: database is not available right now.";
      }
      throw err;
    }

    return `Saved: ${name}`;
  }

  return {
    getText,
    getTemplate,
    setOverride,
    getAllLinksReply,
    getSingleLinkReply,
    getUnknownCommandReply,
    getUnavailableCommandReply,
    handleSetText,
  };
}

module.exports = { createTexts };
