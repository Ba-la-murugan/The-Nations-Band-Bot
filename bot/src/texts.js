// Resolves and formats static/saved bot texts and FWA base links (SPECS S2, S10, DEC-11).

const DIGITS_RE = /^\d+$/;

function normalizeText(value) {
  if (Array.isArray(value)) return value.join("\n");
  return typeof value === "string" ? value : "";
}

function createTexts(commandsData) {
  const defaultResponses = commandsData.responses || {};
  const defaultBaseLinks = commandsData.baseLinks || {};
  const overrides = new Map();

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

  return {
    getText,
    getTemplate,
    setOverride,
    getAllLinksReply,
    getSingleLinkReply,
    getUnknownCommandReply,
    getUnavailableCommandReply,
  };
}

module.exports = { createTexts };
