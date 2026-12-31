// Clash of Clans API client via the fixed RoyaleAPI proxy (SPECS S15, DEC-04, NFR-09).
// Enforces a 10-second timeout, strict shape validation, minimal field extraction,
// and secret-free error handling.

const DEFAULT_TIMEOUT_MS = 10000;
const CLAN_TAG_RE = /^#[0289PYLQGRJCUV]{3,12}$/;
const SEASON_RE = /^(\d{4}-(0[1-9]|1[0-2]))(?:-\d{2})?$/;
const CONTROL_CHARS_RE = /[\r\n\u0000-\u001f\u007f]/g;

class ClashApiError extends Error {
  constructor(message = "Game data is not available right now.", options = {}) {
    super(message);
    this.name = "ClashApiError";
    this.status = options.status || 0;
    this.reason = options.reason || "error";
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeText(value, maxLen) {
  return value.replace(CONTROL_CHARS_RE, " ").trim().slice(0, maxLen);
}

function parseBadgeUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 500 || /\s/.test(value)) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (url.hostname !== "api-assets.clashofclans.com" && !url.hostname.endsWith(".clashofclans.com")) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeTag(rawTag) {
  if (typeof rawTag !== "string") return null;
  let tag = rawTag.trim().toUpperCase().replace(/O/g, "0");
  if (!tag.startsWith("#")) tag = `#${tag}`;
  return CLAN_TAG_RE.test(tag) ? tag : null;
}

function parseClanPayload(data) {
  if (!isPlainObject(data)) {
    throw new ClashApiError("Game data returned an invalid clan payload.", { reason: "invalid_shape" });
  }
  const tag = normalizeTag(data.tag);
  if (!tag) {
    throw new ClashApiError("Game data returned an invalid clan tag.", { reason: "invalid_shape" });
  }
  if (typeof data.name !== "string" || sanitizeText(data.name, 64).length === 0) {
    throw new ClashApiError("Game data returned an invalid clan name.", { reason: "invalid_shape" });
  }
  if (typeof data.type !== "string" || data.type.trim().length === 0) {
    throw new ClashApiError("Game data returned an invalid clan type.", { reason: "invalid_shape" });
  }
  if (data.description !== undefined && typeof data.description !== "string") {
    throw new ClashApiError("Game data returned an invalid clan description.", { reason: "invalid_shape" });
  }
  if (
    !isPlainObject(data.warLeague) ||
    typeof data.warLeague.name !== "string" ||
    sanitizeText(data.warLeague.name, 64).length === 0
  ) {
    throw new ClashApiError("Game data returned an invalid clan warLeague.", { reason: "invalid_shape" });
  }
  if (!Array.isArray(data.memberList)) {
    throw new ClashApiError("Game data returned an invalid clan memberList.", { reason: "invalid_shape" });
  }

  const members = [];
  for (const item of data.memberList) {
    if (!isPlainObject(item)) {
      throw new ClashApiError("Game data returned an invalid member entry.", { reason: "invalid_shape" });
    }
    const memberTag = normalizeTag(item.tag);
    if (!memberTag) {
      throw new ClashApiError("Game data returned an invalid member tag.", { reason: "invalid_shape" });
    }
    if (typeof item.name !== "string" || sanitizeText(item.name, 64).length === 0) {
      throw new ClashApiError("Game data returned an invalid member name.", { reason: "invalid_shape" });
    }
    if (typeof item.role !== "string" || item.role.trim().length === 0) {
      throw new ClashApiError("Game data returned an invalid member role.", { reason: "invalid_shape" });
    }
    if (
      typeof item.townHallLevel !== "number" ||
      !Number.isInteger(item.townHallLevel) ||
      item.townHallLevel < 1 ||
      item.townHallLevel > 30
    ) {
      throw new ClashApiError("Game data returned an invalid member Town Hall level.", {
        reason: "invalid_shape",
      });
    }

    members.push({
      tag: memberTag,
      name: sanitizeText(item.name, 64),
      role: item.role.trim(),
      townHallLevel: item.townHallLevel,
    });
  }

  return {
    tag,
    name: sanitizeText(data.name, 64),
    type: data.type.trim(),
    description: typeof data.description === "string" ? sanitizeText(data.description, 1024) : "",
    warLeague: sanitizeText(data.warLeague.name, 64),
    badgeUrl: isPlainObject(data.badgeUrls) ? parseBadgeUrl(data.badgeUrls.small) : null,
    members,
  };
}

function parseCwlGroupPayload(data) {
  if (!isPlainObject(data)) {
    throw new ClashApiError("Game data returned an invalid CWL group payload.", {
      reason: "invalid_shape",
    });
  }
  if (typeof data.state !== "string" || data.state.trim().length === 0) {
    throw new ClashApiError("Game data returned an invalid CWL group state.", {
      reason: "invalid_shape",
    });
  }
  const state = data.state.trim();
  if (state === "notInWar") {
    return null;
  }
  const seasonMatch =
    typeof data.season === "string" ? SEASON_RE.exec(data.season.trim()) : null;
  if (!seasonMatch) {
    throw new ClashApiError("Game data returned an invalid CWL group season.", {
      reason: "invalid_shape",
    });
  }
  return {
    state,
    season: seasonMatch[1],
  };
}

function createClashClient(deps = {}) {
  const config = deps.config || {};
  const logger = deps.logger || require("./logger");
  const fetchFn = deps.fetch || globalThis.fetch;
  const timeoutMs =
    typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_TIMEOUT_MS;

  const baseUrl = String(config.COC_API_BASE_URL || "https://cocproxy.royaleapi.dev/v1").replace(
    /\/+$/,
    ""
  );
  const apiToken = typeof config.COC_API_TOKEN === "string" ? config.COC_API_TOKEN.trim() : "";

  function isConfigured() {
    return apiToken.length > 0;
  }

  async function requestJson(endpointPath, label) {
    if (!isConfigured()) {
      throw new ClashApiError("Game data key is not configured.", { reason: "not_configured" });
    }
    if (typeof fetchFn !== "function") {
      throw new ClashApiError("Game data HTTP client is unavailable.", { reason: "no_fetch" });
    }

    const url = `${baseUrl}${endpointPath}`;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    let response;
    try {
      response = await fetchFn(url, {
        method: "GET",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          Accept: "application/json",
        },
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut || (err && (err.name === "AbortError" || err.name === "TimeoutError"))) {
        logger.warn(`Clash API ${label} request timed out.`);
        throw new ClashApiError("Game data request timed out.", { reason: "timeout" });
      }
      logger.warn(`Clash API ${label} request failed due to a network error.`);
      throw new ClashApiError("Game data request failed.", { reason: "network" });
    } finally {
      clearTimeout(timer);
    }

    if (response && response.status === 404) {
      return null;
    }

    if (!response || !response.ok) {
      const status = response && typeof response.status === "number" ? response.status : 0;
      logger.warn(`Clash API ${label} failed with HTTP ${status || "unknown"}.`);
      throw new ClashApiError(`Game data request failed (HTTP ${status || "unknown"}).`, {
        status,
        reason: "http_error",
      });
    }

    try {
      return await response.json();
    } catch {
      logger.warn(`Clash API ${label} returned malformed JSON.`);
      throw new ClashApiError("Game data returned malformed JSON.", { reason: "invalid_json" });
    }
  }

  async function getClan(rawTag) {
    const tag = normalizeTag(rawTag);
    if (!tag) {
      throw new TypeError("Invalid clan tag.");
    }
    const payload = await requestJson(`/clans/${encodeURIComponent(tag)}`, "clan");
    if (payload === null) return null;
    try {
      return parseClanPayload(payload);
    } catch (err) {
      logger.warn("Clash API clan response failed shape validation.");
      throw err;
    }
  }

  async function getCwlGroup(rawTag) {
    const tag = normalizeTag(rawTag);
    if (!tag) {
      throw new TypeError("Invalid clan tag.");
    }
    const payload = await requestJson(
      `/clans/${encodeURIComponent(tag)}/currentwar/leaguegroup`,
      "cwl_group"
    );
    if (payload === null) return null;
    try {
      return parseCwlGroupPayload(payload);
    } catch (err) {
      logger.warn("Clash API CWL group response failed shape validation.");
      throw err;
    }
  }

  return {
    isConfigured,
    getClan,
    getCwlGroup,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  ClashApiError,
  normalizeTag,
  parseClanPayload,
  parseCwlGroupPayload,
  createClashClient,
};
