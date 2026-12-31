// Reads, validates, and freezes bot configuration and startup content rules (SPECS S3, S13).

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { validateClashLink } = require("./texts");

const CHANNEL_ID_RE = /^C-?[A-Za-z0-9]+$/;
const DIGITS_RE = /^\d+$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const VALID_LOG_LEVELS = new Set(["DEBUG", "INFO", "WARN", "ERROR"]);
const VALID_TRANSPORTS = new Set(["puppeteer", "ws"]);
const MIN_SESSION_KEY_LENGTH = 16;
const REQUIRED_TEXT_KEYS = ["help", "cwl", "cwlrules", "clans", "bonus", "fwa"];
const REQUIRED_TEMPLATE_KEYS = ["linksHeader", "thSingleFormat", "thListFormat", "invalidTh", "unknownCommand"];

const FIXED = Object.freeze({
  COC_API_BASE_URL: "https://cocproxy.royaleapi.dev/v1",
  HEARTBEAT_INTERVAL: 30000,
  RECONNECT_BASE_DELAY: 2000,
  RECONNECT_MAX_DELAY: 60000,
  COOLDOWN_MS: 5000,
  MAX_SENDS_PER_MIN: 10,
  MIN_SEND_INTERVAL: 1500,
  PG_POOL_MAX: 5,
  PG_TIMEOUT_MS: 10000,
  // Browser transport limits (SPECS S3, ROADMAP T-P1-02).
  PAGE_LOAD_TIMEOUT_MS: 45000,
  SEND_TIMEOUT_MS: 20000,
  PAGE_RELOAD_INTERVAL: 6 * 60 * 60 * 1000,
  SESSION_SAVE_INTERVAL: 15 * 60 * 1000,
  // Healthchecks.io heartbeat stays inside the 5-15 minute window (SPECS S14).
  HEARTBEAT_PING_INTERVAL: 10 * 60 * 1000,
  HEARTBEAT_TIMEOUT: 10000,
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parsePositiveInt(raw, fieldName) {
  const str = typeof raw === "string" ? raw.trim() : "";
  if (!DIGITS_RE.test(str)) {
    throw new Error(`Invalid ${fieldName}: must be a positive whole number.`);
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid ${fieldName}: out of safe integer range.`);
  }
  return num;
}

function parseChannelIds(raw, transport = "puppeteer") {
  const str = typeof raw === "string" ? raw.trim() : "";
  if (!str) {
    if (transport === "puppeteer") {
      return ["*"];
    }
    throw new Error("Missing required setting: CHANNEL_IDS.");
  }
  if (str === "*" || str.toUpperCase() === "ALL") {
    return ["*"];
  }
  const items = str.split(",").map((part) => part.trim());
  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (!CHANNEL_ID_RE.test(item)) {
      throw new Error("Invalid CHANNEL_IDS: each ID must match C[-]<alphanumeric>.");
    }
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function parseAdminUserNos(raw) {
  const str = typeof raw === "string" ? raw.trim() : "";
  if (!str) return [];
  const items = str.split(",").map((part) => part.trim());
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const num = parsePositiveInt(item, "ADMIN_USER_NOS");
    if (!seen.has(num)) {
      seen.add(num);
      result.push(num);
    }
  }
  return result;
}

function validateSecretString(raw, fieldName, required) {
  const str = typeof raw === "string" ? raw.trim() : "";
  if (!str) {
    if (required) throw new Error(`Missing required setting: ${fieldName}.`);
    return "";
  }
  if (CONTROL_CHARS_RE.test(str)) {
    throw new Error(`Invalid ${fieldName}: must not contain control characters.`);
  }
  return str;
}

function validatePostgresUrl(raw, fieldName) {
  const str = typeof raw === "string" ? raw.trim() : "";
  if (!str) return "";
  if (CONTROL_CHARS_RE.test(str) || /\s/.test(str)) {
    throw new Error(`Invalid ${fieldName}: must be a single URL with no spaces or control characters.`);
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    throw new Error(`Invalid ${fieldName}: malformed URL.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`Invalid ${fieldName}: must use postgres:// or postgresql://.`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid ${fieldName}: must include a host.`);
  }
  if (!parsed.pathname.replace(/^\/+/, "")) {
    throw new Error(`Invalid ${fieldName}: must include a database name.`);
  }
  return str;
}

function isDisallowedIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isDisallowedPublicHostname(rawHostname) {
  const host = String(rawHostname || "")
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!host) return true;

  const ipType = net.isIP(host);
  if (ipType === 4) {
    return isDisallowedIpv4(host);
  }
  if (ipType === 6) {
    if (host === "::" || host === "::1") return true;
    if (/^(fc|fd|fe8|fe9|fea|feb|ff)/i.test(host)) return true;
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16);
      const lo = Number.parseInt(mappedHex[2], 16);
      const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return isDisallowedIpv4(v4);
    }
    if (host.startsWith("::ffff:")) {
      const tail = host.slice(7);
      if (net.isIPv4(tail)) return isDisallowedIpv4(tail);
      return true;
    }
    return false;
  }

  if (
    !host.includes(".") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa")
  ) {
    return true;
  }
  return false;
}

function validateHttpsUrl(raw, fieldName, expectedProtocol = "https:", options = {}) {
  const str = typeof raw === "string" ? raw.trim() : "";
  if (!str) return "";
  if (CONTROL_CHARS_RE.test(str) || /\s/.test(str)) {
    throw new Error(`Invalid ${fieldName}: must be a single URL with no spaces or control characters.`);
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    throw new Error(`Invalid ${fieldName}: malformed URL.`);
  }
  if (parsed.protocol !== expectedProtocol) {
    throw new Error(`Invalid ${fieldName}: must use ${expectedProtocol}//.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${fieldName}: must not contain embedded credentials.`);
  }
  if (options.requirePublicHost && isDisallowedPublicHostname(parsed.hostname)) {
    throw new Error(`Invalid ${fieldName}: host must be a public address.`);
  }
  return str;
}

function validatePublicHttpsUrl(raw, fieldName = "URL") {
  return validateHttpsUrl(raw, fieldName, "https:", { requirePublicHost: true });
}

// The browser transport talks to the shared Chromium container over the internal
// Docker network, so a private host is expected here (SPECS S3).
function validateInternalHttpUrl(raw, fieldName) {
  const str = typeof raw === "string" ? raw.trim() : "";
  if (!str) return "";
  if (CONTROL_CHARS_RE.test(str) || /\s/.test(str)) {
    throw new Error(`Invalid ${fieldName}: must be a single URL with no spaces or control characters.`);
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    throw new Error(`Invalid ${fieldName}: malformed URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${fieldName}: must use http:// or https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${fieldName}: must not contain embedded credentials.`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid ${fieldName}: must include a host.`);
  }
  return str;
}

function parseTransportName(raw) {
  const str = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!str) return "puppeteer";
  if (!VALID_TRANSPORTS.has(str)) {
    throw new Error("Invalid BAND_TRANSPORT: must be puppeteer or ws.");
  }
  return str;
}

function validateEnv(env = process.env, options = {}) {
  const requirePhase2 = Boolean(options.requirePhase2);

  // The active transport decides which BAND credentials are required (SPECS S3, S13).
  const BAND_TRANSPORT = parseTransportName(env.BAND_TRANSPORT);
  const BROWSER_URL = validateInternalHttpUrl(env.BROWSER_URL, "BROWSER_URL");
  const SESSION_ENCRYPTION_KEY = validateSecretString(
    env.SESSION_ENCRYPTION_KEY,
    "SESSION_ENCRYPTION_KEY",
    false
  );
  if (BAND_TRANSPORT === "puppeteer") {
    if (!BROWSER_URL) {
      throw new Error("Missing required setting: BROWSER_URL.");
    }
    if (!SESSION_ENCRYPTION_KEY) {
      throw new Error("Missing required setting: SESSION_ENCRYPTION_KEY.");
    }
    if (SESSION_ENCRYPTION_KEY.length < MIN_SESSION_KEY_LENGTH) {
      throw new Error(
        `Invalid SESSION_ENCRYPTION_KEY: must be at least ${MIN_SESSION_KEY_LENGTH} characters.`
      );
    }
  }

  const AUTH_TOKEN = validateSecretString(
    env.AUTH_TOKEN,
    "AUTH_TOKEN",
    BAND_TRANSPORT === "ws"
  );
  const BOT_USER_NO = parsePositiveInt(env.BOT_USER_NO, "BOT_USER_NO");
  const CHANNEL_IDS = parseChannelIds(env.CHANNEL_IDS, BAND_TRANSPORT);
  const ADMIN_USER_NOS = parseAdminUserNos(env.ADMIN_USER_NOS);

  const rawAlertChannel = typeof env.ALERT_CHANNEL_ID === "string" ? env.ALERT_CHANNEL_ID.trim() : "";
  let ALERT_CHANNEL_ID = "";
  if (rawAlertChannel) {
    if (!CHANNEL_ID_RE.test(rawAlertChannel)) {
      throw new Error("Invalid ALERT_CHANNEL_ID: must match C-<alphanumeric>.");
    }
    if (!CHANNEL_IDS.includes("*") && !CHANNEL_IDS.includes(rawAlertChannel)) {
      throw new Error("Invalid ALERT_CHANNEL_ID: must also be listed in CHANNEL_IDS.");
    }
    ALERT_CHANNEL_ID = rawAlertChannel;
  }

  const COC_API_TOKEN = validateSecretString(env.COC_API_TOKEN, "COC_API_TOKEN", requirePhase2);

  // Postgres (PLAN R23): the store's only database. Required from Phase 2 on.
  const DATABASE_URL = validatePostgresUrl(env.DATABASE_URL, "DATABASE_URL");
  if (!DATABASE_URL && requirePhase2) {
    throw new Error("Missing required setting: DATABASE_URL.");
  }

  const WEIGHT_LIST_URL = validatePublicHttpsUrl(env.WEIGHT_LIST_URL, "WEIGHT_LIST_URL");
  const HEARTBEAT_URL = validatePublicHttpsUrl(env.HEARTBEAT_URL, "HEARTBEAT_URL");
  const WS_URL = validateHttpsUrl(env.WS_URL, "WS_URL", "wss:");

  const rawPort = typeof env.PORT === "string" ? env.PORT.trim() : "";
  let PORT = 3000;
  if (rawPort) {
    PORT = parsePositiveInt(rawPort, "PORT");
    if (PORT > 65535) {
      throw new Error("Invalid PORT: must be between 1 and 65535.");
    }
  }

  const rawLogLevel = typeof env.LOG_LEVEL === "string" ? env.LOG_LEVEL.trim() : "";
  const LOG_LEVEL = rawLogLevel ? rawLogLevel.toUpperCase() : "INFO";
  if (!VALID_LOG_LEVELS.has(LOG_LEVEL)) {
    throw new Error("Invalid LOG_LEVEL: must be DEBUG, INFO, WARN, or ERROR.");
  }

  return Object.freeze({
    ...FIXED,
    BAND_TRANSPORT,
    BROWSER_URL,
    SESSION_ENCRYPTION_KEY,
    AUTH_TOKEN,
    BOT_USER_NO,
    CHANNEL_IDS: Object.freeze(CHANNEL_IDS),
    ADMIN_USER_NOS: Object.freeze(ADMIN_USER_NOS),
    ALERT_CHANNEL_ID,
    COC_API_TOKEN,
    DATABASE_URL,
    WEIGHT_LIST_URL,
    HEARTBEAT_URL,
    WS_URL,
    PORT,
    LOG_LEVEL,
  });
}

function isValidTextValue(value) {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value) && value.length > 0) {
    return value.every((line) => typeof line === "string") && value.join("\n").trim().length > 0;
  }
  return false;
}

function validateCommandsConfig(data) {
  if (!isPlainObject(data)) {
    throw new Error("Invalid commands.json: root must be a JSON object.");
  }

  if (!isPlainObject(data.responses)) {
    throw new Error("Invalid commands.json: missing responses object.");
  }
  for (const key of REQUIRED_TEXT_KEYS) {
    if (!isValidTextValue(data.responses[key])) {
      throw new Error(`Invalid commands.json: missing or empty responses.${key}.`);
    }
  }
  for (const key of REQUIRED_TEMPLATE_KEYS) {
    if (typeof data.responses[key] !== "string" || data.responses[key].trim().length === 0) {
      throw new Error(`Invalid commands.json: missing or empty responses.${key}.`);
    }
  }

  if (!isPlainObject(data.baseLinks)) {
    throw new Error("Invalid commands.json: missing baseLinks object.");
  }
  for (const [levelKey, link] of Object.entries(data.baseLinks)) {
    if (!DIGITS_RE.test(levelKey)) {
      throw new Error(`Invalid commands.json: baseLinks key "${levelKey}" must be a whole number.`);
    }
    const level = Number(levelKey);
    if (!Number.isSafeInteger(level) || level < 8 || level > 30) {
      throw new Error(`Invalid commands.json: baseLinks level ${levelKey} must be between 8 and 30.`);
    }
    if (typeof link !== "string" || validateClashLink(link) !== null) {
      throw new Error(`Invalid commands.json: baseLinks.${levelKey} must be a valid Clash of Clans link.`);
    }
  }

  if (!isPlainObject(data.leagueSpots)) {
    throw new Error("Invalid commands.json: missing leagueSpots object.");
  }
  if (!Object.prototype.hasOwnProperty.call(data.leagueSpots, "default")) {
    throw new Error("Invalid commands.json: leagueSpots.default is required.");
  }
  for (const [league, spots] of Object.entries(data.leagueSpots)) {
    if (typeof spots !== "number" || !Number.isInteger(spots) || spots < 1 || spots > 50) {
      throw new Error(`Invalid commands.json: leagueSpots["${league}"] must be an integer from 1 to 50.`);
    }
  }

  return data;
}

function loadCommandsFile(commandsPath = path.resolve(__dirname, "../content/commands.json")) {
  let raw;
  try {
    raw = fs.readFileSync(commandsPath, "utf8");
  } catch (err) {
    throw new Error(`Cannot read commands.json: ${err.code || err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid commands.json: malformed JSON.");
  }
  return validateCommandsConfig(parsed);
}

function loadConfig(options = {}) {
  const dotenv = options.dotenv || require("dotenv");
  const envPath = options.envPath || path.resolve(__dirname, "../.env");
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, quiet: true });
  }
  const config = validateEnv(options.env || process.env, options);
  const commands = options.commandsData
    ? validateCommandsConfig(options.commandsData)
    : options.skipCommandsFile
      ? null
      : loadCommandsFile(options.commandsPath);

  return { config, commands };
}

function getSecretValues(config) {
  const values = [
    config.AUTH_TOKEN,
    config.COC_API_TOKEN,
    config.DATABASE_URL,
    config.WEIGHT_LIST_URL,
    config.SESSION_ENCRYPTION_KEY,
    config.HEARTBEAT_URL,
  ];
  if (typeof config.DATABASE_URL === "string" && config.DATABASE_URL.length > 0) {
    try {
      const parsed = new URL(config.DATABASE_URL);
      if (parsed.password) {
        values.push(parsed.password);
        try {
          const decoded = decodeURIComponent(parsed.password);
          if (decoded && decoded !== parsed.password) values.push(decoded);
        } catch {
          // Ignore malformed percent-encoding.
        }
      }
    } catch {
      // Ignore unparseable URL.
    }
  }
  return values.filter(Boolean);
}

module.exports = {
  FIXED,
  isDisallowedPublicHostname,
  validatePublicHttpsUrl,
  validateInternalHttpUrl,
  parseTransportName,
  validateEnv,
  validateCommandsConfig,
  loadCommandsFile,
  loadConfig,
  getSecretValues,
};
