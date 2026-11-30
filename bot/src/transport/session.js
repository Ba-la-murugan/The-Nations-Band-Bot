// Encrypts and persists the BAND browser session (cookies + localStorage) so it can be
// restored after a restart without touching container disk (NFR-03, NFR-05, SECURITY T1).
//
// The stored row is AES-256-GCM ciphertext; the key is derived from SESSION_ENCRYPTION_KEY
// with scrypt. Nothing in this module logs cookie names, values, or storage contents.

const crypto = require("node:crypto");

const FORMAT_VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SCRYPT_SALT = "nations-band-bot/session/v1";
const MIN_SECRET_LENGTH = 16;
const MAX_SESSION_BYTES = 512 * 1024;
const MAX_COOKIES = 200;
const MAX_ORIGINS = 10;
const MAX_STORAGE_ITEMS = 200;
const MAX_STRING_LENGTH = 8192;
const PAYLOAD_RE = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const BAND_ORIGIN_RE = /^https:\/\/([a-z0-9-]+\.)*band\.us$/;
const BAND_COOKIE_DOMAIN_RE = /(^|\.)band\.us$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isBoundedString(value, max = MAX_STRING_LENGTH) {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isBandOrigin(origin) {
  return typeof origin === "string" && BAND_ORIGIN_RE.test(origin);
}

function isBandCookieDomain(domain) {
  return typeof domain === "string" && BAND_COOKIE_DOMAIN_RE.test(domain.replace(/^\./, "."));
}

function deriveKey(secret) {
  const trimmed = typeof secret === "string" ? secret.trim() : "";
  if (trimmed.length < MIN_SECRET_LENGTH) {
    throw new Error(`SESSION_ENCRYPTION_KEY must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  return crypto.scryptSync(trimmed, SCRYPT_SALT, KEY_BYTES);
}

function normalizeCookie(raw) {
  if (!isPlainObject(raw)) return null;
  if (!isBoundedString(raw.name, 256) || typeof raw.value !== "string") return null;
  if (!isBoundedString(raw.domain, 256) || !isBandCookieDomain(raw.domain)) return null;
  const cookie = {
    name: raw.name,
    value: raw.value.slice(0, MAX_STRING_LENGTH),
    domain: raw.domain,
    path: typeof raw.path === "string" && raw.path.startsWith("/") ? raw.path : "/",
  };
  if (typeof raw.expires === "number" && Number.isFinite(raw.expires) && raw.expires > 0) {
    cookie.expires = Math.floor(raw.expires);
  }
  if (typeof raw.httpOnly === "boolean") cookie.httpOnly = raw.httpOnly;
  if (typeof raw.secure === "boolean") cookie.secure = raw.secure;
  if (raw.sameSite === "Strict" || raw.sameSite === "Lax" || raw.sameSite === "None") {
    cookie.sameSite = raw.sameSite;
  }
  return cookie;
}

function normalizeOrigin(raw) {
  if (!isPlainObject(raw) || !isBandOrigin(raw.origin)) return null;
  const items = Array.isArray(raw.localStorage) ? raw.localStorage : [];
  const storage = [];
  for (const item of items) {
    if (storage.length >= MAX_STORAGE_ITEMS) break;
    if (!isPlainObject(item)) continue;
    if (!isBoundedString(item.name, 256) || typeof item.value !== "string") continue;
    storage.push({ name: item.name, value: item.value.slice(0, MAX_STRING_LENGTH) });
  }
  return { origin: raw.origin, localStorage: storage };
}

// Keep only the fields the browser transport needs, and only for *.band.us.
// Anything malformed is dropped rather than trusted (SEC-E: validate at the boundary).
function normalizeSession(raw) {
  if (!isPlainObject(raw)) throw new TypeError("Invalid session: expected an object.");

  const cookies = [];
  for (const item of Array.isArray(raw.cookies) ? raw.cookies : []) {
    if (cookies.length >= MAX_COOKIES) break;
    const cookie = normalizeCookie(item);
    if (cookie) cookies.push(cookie);
  }

  const origins = [];
  for (const item of Array.isArray(raw.origins) ? raw.origins : []) {
    if (origins.length >= MAX_ORIGINS) break;
    const origin = normalizeOrigin(item);
    if (origin) origins.push(origin);
  }

  const savedAt =
    typeof raw.savedAt === "number" && Number.isFinite(raw.savedAt) && raw.savedAt > 0
      ? Math.floor(raw.savedAt)
      : Date.now();

  return { savedAt, cookies, origins };
}

function createSessionCipher(secret, deps = {}) {
  const cryptoLib = deps.crypto || crypto;
  const key = deriveKey(secret);

  function encrypt(session) {
    const normalized = normalizeSession(session);
    const text = JSON.stringify(normalized);
    if (Buffer.byteLength(text, "utf8") > MAX_SESSION_BYTES) {
      throw new RangeError("BAND session is too large to store.");
    }
    const iv = cryptoLib.randomBytes(IV_BYTES);
    const cipher = cryptoLib.createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      FORMAT_VERSION,
      iv.toString("base64url"),
      tag.toString("base64url"),
      encrypted.toString("base64url"),
    ].join(".");
  }

  // A wrong key, a tampered payload, or a malformed row all return null: the caller then
  // starts a fresh capture instead of silently using a half-valid session.
  function decrypt(payload) {
    if (typeof payload !== "string" || payload.length > MAX_SESSION_BYTES * 2) return null;
    const match = PAYLOAD_RE.exec(payload);
    if (!match) return null;
    try {
      const iv = Buffer.from(match[1], "base64url");
      const tag = Buffer.from(match[2], "base64url");
      const data = Buffer.from(match[3], "base64url");
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return null;
      const decipher = cryptoLib.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      const text = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
      return normalizeSession(JSON.parse(text));
    } catch {
      return null;
    }
  }

  return { encrypt, decrypt };
}

function createSessionManager(deps = {}) {
  const cipher = deps.cipher || null;
  const store = deps.store || null;
  const logger = deps.logger || { warn() {}, info() {}, error() {}, debug() {} };
  const nowFn = deps.now || Date.now;

  function usable() {
    if (!cipher) return false;
    if (!store || typeof store.getSession !== "function") return false;
    if (typeof store.isConfigured === "function" && !store.isConfigured()) return false;
    return true;
  }

  // Never throws: a missing or unreadable session only means "capture one again".
  async function load() {
    if (!usable()) return null;
    try {
      const row = await store.getSession();
      if (!row || typeof row.payload !== "string") return null;
      const session = cipher.decrypt(row.payload);
      if (!session) {
        logger.warn("Saved BAND session could not be read; a fresh capture is needed.");
        return null;
      }
      return session;
    } catch {
      logger.warn("Saved BAND session is unavailable right now.");
      return null;
    }
  }

  // Never throws: the bot keeps working in memory if the database refuses the write.
  async function save(session) {
    if (!usable()) return false;
    try {
      const payload = cipher.encrypt({ ...session, savedAt: nowFn() });
      await store.saveSession(payload, nowFn());
      return true;
    } catch {
      logger.warn("Could not save the BAND session.");
      return false;
    }
  }

  return { load, save, isUsable: usable };
}

module.exports = {
  MAX_SESSION_BYTES,
  normalizeSession,
  deriveKey,
  createSessionCipher,
  createSessionManager,
};
