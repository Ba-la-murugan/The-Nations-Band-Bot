// Cloudflare D1 REST store with parameterized queries, 10s timeout,
// change audit log, and outage health tracking (SPECS S12, FR-19, FR-23, NFR-03, NFR-09, NFR-11).

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_CLANS = 20;
const CLAN_TAG_RE = /^#[0289PYLQGRJCUV]{3,12}$/;
const CWL_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SAFE_NAME_RE = /^[a-z0-9_]{1,64}$/;

const SCHEMA_STATEMENTS = Object.freeze([
  {
    sql: [
      "CREATE TABLE IF NOT EXISTS clans (",
      "  tag TEXT PRIMARY KEY,",
      "  name TEXT NOT NULL,",
      "  added_by INTEGER NOT NULL,",
      "  added_at INTEGER NOT NULL",
      ")",
    ].join("\n"),
    params: [],
  },
  {
    sql: [
      "CREATE TABLE IF NOT EXISTS clan_state (",
      "  tag TEXT NOT NULL,",
      "  cwl_month TEXT NOT NULL,",
      "  locked_at INTEGER,",
      "  full_alert_sent_at INTEGER,",
      "  admin_mark TEXT CHECK (admin_mark IN ('started', 'not_started') OR admin_mark IS NULL),",
      "  marked_by INTEGER,",
      "  marked_at INTEGER,",
      "  PRIMARY KEY (tag, cwl_month),",
      "  FOREIGN KEY (tag) REFERENCES clans(tag) ON DELETE CASCADE",
      ")",
    ].join("\n"),
    params: [],
  },
  {
    sql: "CREATE INDEX IF NOT EXISTS idx_clan_state_month ON clan_state (cwl_month)",
    params: [],
  },
  {
    sql: [
      "CREATE TABLE IF NOT EXISTS texts (",
      "  name TEXT PRIMARY KEY,",
      "  value TEXT NOT NULL,",
      "  updated_by INTEGER NOT NULL,",
      "  updated_at INTEGER NOT NULL",
      ")",
    ].join("\n"),
    params: [],
  },
  {
    sql: [
      "CREATE TABLE IF NOT EXISTS settings (",
      "  name TEXT PRIMARY KEY,",
      "  value TEXT NOT NULL,",
      "  updated_by INTEGER NOT NULL,",
      "  updated_at INTEGER NOT NULL",
      ")",
    ].join("\n"),
    params: [],
  },
  {
    sql: [
      "CREATE TABLE IF NOT EXISTS changes (",
      "  id INTEGER PRIMARY KEY AUTOINCREMENT,",
      "  changed_at INTEGER NOT NULL,",
      "  admin_user_no INTEGER NOT NULL,",
      "  kind TEXT NOT NULL,",
      "  target TEXT NOT NULL",
      ")",
    ].join("\n"),
    params: [],
  },
]);

class StoreUnavailableError extends Error {
  constructor(message = "Database is not available right now.") {
    super(message);
    this.name = "StoreUnavailableError";
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertPositiveAdmin(adminUserNo) {
  if (typeof adminUserNo !== "number" || !Number.isSafeInteger(adminUserNo) || adminUserNo <= 0) {
    throw new TypeError("Invalid adminUserNo: must be a positive safe integer.");
  }
}

function assertTimestamp(ms, fieldName = "timestamp") {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw new TypeError(`Invalid ${fieldName}: must be a non-negative finite number.`);
  }
  return Math.floor(ms);
}

function assertClanTag(tag) {
  if (typeof tag !== "string" || !CLAN_TAG_RE.test(tag)) {
    throw new TypeError("Invalid clan tag.");
  }
}

function assertCwlMonth(cwlMonth) {
  if (typeof cwlMonth !== "string" || !CWL_MONTH_RE.test(cwlMonth)) {
    throw new TypeError("Invalid CWL month: expected YYYY-MM.");
  }
}

function assertSafeName(name, fieldName = "name") {
  if (typeof name !== "string" || !SAFE_NAME_RE.test(name)) {
    throw new TypeError(`Invalid ${fieldName}.`);
  }
}

function sanitizeClanName(name) {
  if (typeof name !== "string") return "";
  return name.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").trim().slice(0, 64);
}

function createStore(deps = {}) {
  const config = deps.config || {};
  const logger = deps.logger || require("./logger");
  const fetchFn = deps.fetch || globalThis.fetch;
  const nowFn = deps.now || Date.now;
  const timeoutMs =
    typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_TIMEOUT_MS;

  const baseUrl = String(config.D1_API_BASE_URL || "https://api.cloudflare.com/client/v4").replace(
    /\/+$/,
    ""
  );
  const accountId = typeof config.D1_ACCOUNT_ID === "string" ? config.D1_ACCOUNT_ID.trim() : "";
  const databaseId = typeof config.D1_DATABASE_ID === "string" ? config.D1_DATABASE_ID.trim() : "";
  const apiToken = typeof config.D1_API_TOKEN === "string" ? config.D1_API_TOKEN.trim() : "";

  const configured = Boolean(accountId && databaseId && apiToken);
  const endpointUrl = configured
    ? `${baseUrl}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`
    : "";

  let dbOk = true;
  let problemSince = 0;

  function markSuccess() {
    dbOk = true;
    problemSince = 0;
  }

  function markFailure() {
    dbOk = false;
    if (problemSince === 0) {
      problemSince = nowFn();
    }
  }

  function isConfigured() {
    return configured;
  }

  function getDatabaseState() {
    if (!configured) {
      return { configured: false, ok: true, problemSince: 0 };
    }
    return { configured: true, ok: dbOk, problemSince };
  }

  async function executePayload(payload) {
    if (!configured) {
      throw new StoreUnavailableError("Database is not configured.");
    }
    if (typeof fetchFn !== "function") {
      markFailure();
      throw new StoreUnavailableError("Database HTTP client is unavailable.");
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    let response;
    try {
      response = await fetchFn(endpointUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      markFailure();
      if (timedOut || (err && (err.name === "AbortError" || err.name === "TimeoutError"))) {
        logger.warn("Database request timed out.");
        throw new StoreUnavailableError("Database request timed out.");
      }
      logger.warn("Database request failed due to a network error.");
      throw new StoreUnavailableError("Database request failed.");
    } finally {
      clearTimeout(timer);
    }

    if (!response || !response.ok) {
      const status = response && typeof response.status === "number" ? response.status : "unknown";
      markFailure();
      logger.warn(`Database request failed with HTTP ${status}.`);
      throw new StoreUnavailableError(`Database request failed (HTTP ${status}).`);
    }

    let data;
    try {
      data = await response.json();
    } catch {
      markFailure();
      logger.warn("Database returned malformed JSON.");
      throw new StoreUnavailableError("Database returned an invalid response.");
    }

    if (!isPlainObject(data) || data.success !== true || !Array.isArray(data.result)) {
      const firstCode =
        isPlainObject(data) && Array.isArray(data.errors) && data.errors[0] && data.errors[0].code
          ? data.errors[0].code
          : "unknown";
      markFailure();
      logger.warn(`Database query rejected (code: ${String(firstCode)}).`);
      throw new StoreUnavailableError("Database query failed.");
    }

    for (const entry of data.result) {
      if (!isPlainObject(entry) || entry.success === false) {
        markFailure();
        logger.warn("Database statement failed.");
        throw new StoreUnavailableError("Database query failed.");
      }
      if (entry.results !== undefined && !Array.isArray(entry.results)) {
        markFailure();
        logger.warn("Database returned unexpected row format.");
        throw new StoreUnavailableError("Database returned an invalid response.");
      }
    }

    markSuccess();
    return data.result;
  }

  async function query(sql, params = []) {
    if (typeof sql !== "string" || sql.trim().length === 0) {
      throw new TypeError("SQL query must be a non-empty string.");
    }
    if (!Array.isArray(params)) {
      throw new TypeError("SQL params must be an array.");
    }
    const resultList = await executePayload({ sql, params });
    const first = resultList[0];
    return first && Array.isArray(first.results) ? first.results : [];
  }

  async function batch(statements) {
    if (!Array.isArray(statements) || statements.length === 0) {
      throw new TypeError("Batch statements must be a non-empty array.");
    }
    const normalized = statements.map((stmt) => {
      if (!stmt || typeof stmt.sql !== "string" || stmt.sql.trim().length === 0) {
        throw new TypeError("Each batch statement requires a non-empty sql string.");
      }
      const params = stmt.params === undefined ? [] : stmt.params;
      if (!Array.isArray(params)) {
        throw new TypeError("Each batch statement params must be an array.");
      }
      return { sql: stmt.sql, params };
    });
    return executePayload({ batch: normalized });
  }

  async function initSchema() {
    await batch(SCHEMA_STATEMENTS);
  }

  async function listClans() {
    const rows = await query(
      "SELECT tag, name, added_by, added_at FROM clans ORDER BY added_at ASC, tag ASC",
      []
    );
    return rows.map((row) => ({
      tag: String(row.tag),
      name: String(row.name),
      addedBy: Number(row.added_by),
      addedAt: Number(row.added_at),
    }));
  }

  async function addClans(clansToAdd, adminUserNo, nowMs = nowFn()) {
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);
    if (!Array.isArray(clansToAdd)) {
      throw new TypeError("clansToAdd must be an array.");
    }
    if (clansToAdd.length > MAX_CLANS) {
      throw new RangeError(`Cannot add more than ${MAX_CLANS} clans at once.`);
    }
    if (clansToAdd.length === 0) return [];

    const statements = [];
    const normalized = [];
    for (const entry of clansToAdd) {
      if (!isPlainObject(entry)) {
        throw new TypeError("Each clan entry must be an object.");
      }
      assertClanTag(entry.tag);
      const cleanName = sanitizeClanName(entry.name);
      if (!cleanName) {
        throw new TypeError("Clan name must not be empty.");
      }
      normalized.push({ tag: entry.tag, name: cleanName, addedBy: adminUserNo, addedAt: ts });
      statements.push({
        sql: "INSERT INTO clans (tag, name, added_by, added_at) VALUES (?, ?, ?, ?)",
        params: [entry.tag, cleanName, adminUserNo, ts],
      });
      statements.push({
        sql: "INSERT INTO changes (changed_at, admin_user_no, kind, target) VALUES (?, ?, ?, ?)",
        params: [ts, adminUserNo, "add_clan", entry.tag],
      });
    }

    await batch(statements);
    return normalized;
  }

  async function removeClans(tags, adminUserNo, nowMs = nowFn()) {
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);
    if (!Array.isArray(tags)) {
      throw new TypeError("tags must be an array.");
    }
    if (tags.length === 0) return [];

    const statements = [];
    for (const tag of tags) {
      assertClanTag(tag);
      // Delete clan_state explicitly in the same batch so cascades never depend on PRAGMA foreign_keys.
      statements.push({
        sql: "DELETE FROM clan_state WHERE tag = ?",
        params: [tag],
      });
      statements.push({
        sql: "DELETE FROM clans WHERE tag = ?",
        params: [tag],
      });
      statements.push({
        sql: "INSERT INTO changes (changed_at, admin_user_no, kind, target) VALUES (?, ?, ?, ?)",
        params: [ts, adminUserNo, "remove_clan", tag],
      });
    }

    await batch(statements);
    return tags.slice();
  }

  async function getClanStatesForMonth(cwlMonth) {
    assertCwlMonth(cwlMonth);
    const rows = await query(
      [
        "SELECT tag, cwl_month, locked_at, full_alert_sent_at, admin_mark, marked_by, marked_at",
        "FROM clan_state",
        "WHERE cwl_month = ?",
      ].join(" "),
      [cwlMonth]
    );
    return rows.map((row) => ({
      tag: String(row.tag),
      cwlMonth: String(row.cwl_month),
      lockedAt: row.locked_at === null || row.locked_at === undefined ? null : Number(row.locked_at),
      fullAlertSentAt:
        row.full_alert_sent_at === null || row.full_alert_sent_at === undefined
          ? null
          : Number(row.full_alert_sent_at),
      adminMark: row.admin_mark === null || row.admin_mark === undefined ? null : String(row.admin_mark),
      markedBy: row.marked_by === null || row.marked_by === undefined ? null : Number(row.marked_by),
      markedAt: row.marked_at === null || row.marked_at === undefined ? null : Number(row.marked_at),
    }));
  }

  async function setClanMarks(tags, cwlMonth, mark, adminUserNo, nowMs = nowFn()) {
    assertCwlMonth(cwlMonth);
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);
    if (mark !== "started" && mark !== "not_started") {
      throw new TypeError("Invalid mark: must be 'started' or 'not_started'.");
    }
    if (!Array.isArray(tags)) {
      throw new TypeError("tags must be an array.");
    }
    if (tags.length === 0) return [];

    const changeKind = mark === "started" ? "mark_started" : "mark_not_started";
    const statements = [];
    for (const tag of tags) {
      assertClanTag(tag);
      statements.push({
        sql: [
          "INSERT INTO clan_state (tag, cwl_month, admin_mark, marked_by, marked_at)",
          "VALUES (?, ?, ?, ?, ?)",
          "ON CONFLICT(tag, cwl_month) DO UPDATE SET",
          "  admin_mark = excluded.admin_mark,",
          "  marked_by = excluded.marked_by,",
          "  marked_at = excluded.marked_at",
        ].join(" "),
        params: [tag, cwlMonth, mark, adminUserNo, ts],
      });
      statements.push({
        sql: "INSERT INTO changes (changed_at, admin_user_no, kind, target) VALUES (?, ?, ?, ?)",
        params: [ts, adminUserNo, changeKind, tag],
      });
    }

    await batch(statements);
    return tags.slice();
  }

  async function lockClan(tag, cwlMonth, nowMs = nowFn()) {
    assertClanTag(tag);
    assertCwlMonth(cwlMonth);
    const ts = assertTimestamp(nowMs);
    await query(
      [
        "INSERT INTO clan_state (tag, cwl_month, locked_at)",
        "VALUES (?, ?, ?)",
        "ON CONFLICT(tag, cwl_month) DO UPDATE SET",
        "  locked_at = COALESCE(clan_state.locked_at, excluded.locked_at)",
      ].join(" "),
      [tag, cwlMonth, ts]
    );
  }

  async function markFullAlertSent(tag, cwlMonth, nowMs = nowFn()) {
    assertClanTag(tag);
    assertCwlMonth(cwlMonth);
    const ts = assertTimestamp(nowMs);
    await query(
      [
        "INSERT INTO clan_state (tag, cwl_month, full_alert_sent_at)",
        "VALUES (?, ?, ?)",
        "ON CONFLICT(tag, cwl_month) DO UPDATE SET",
        "  full_alert_sent_at = COALESCE(clan_state.full_alert_sent_at, excluded.full_alert_sent_at)",
      ].join(" "),
      [tag, cwlMonth, ts]
    );
  }

  async function pruneClanStatesBefore(minCwlMonth) {
    assertCwlMonth(minCwlMonth);
    await query("DELETE FROM clan_state WHERE cwl_month < ?", [minCwlMonth]);
  }

  async function listTexts() {
    const rows = await query("SELECT name, value, updated_by, updated_at FROM texts", []);
    return rows.map((row) => ({
      name: String(row.name),
      value: String(row.value),
      updatedBy: Number(row.updated_by),
      updatedAt: Number(row.updated_at),
    }));
  }

  async function setText(name, value, adminUserNo, nowMs = nowFn(), changeKind = "set_text") {
    assertSafeName(name, "text name");
    assertSafeName(changeKind, "changeKind");
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);
    if (typeof value !== "string" || value.length === 0 || value.length > 2000) {
      throw new TypeError("Text value must be 1 to 2000 characters.");
    }
    const nonLineBreakControl = /[\u0000-\u0009\u000b-\u001f\u007f]/;
    if (nonLineBreakControl.test(value)) {
      throw new TypeError("Text value must not contain control characters.");
    }

    await batch([
      {
        sql: [
          "INSERT INTO texts (name, value, updated_by, updated_at)",
          "VALUES (?, ?, ?, ?)",
          "ON CONFLICT(name) DO UPDATE SET",
          "  value = excluded.value,",
          "  updated_by = excluded.updated_by,",
          "  updated_at = excluded.updated_at",
        ].join(" "),
        params: [name, value, adminUserNo, ts],
      },
      {
        // Never record the text's full content in changes (SPECS S12).
        sql: "INSERT INTO changes (changed_at, admin_user_no, kind, target) VALUES (?, ?, ?, ?)",
        params: [ts, adminUserNo, changeKind, name],
      },
    ]);
  }

  async function deleteText(name, adminUserNo, nowMs = nowFn(), changeKind = "reset_text") {
    assertSafeName(name, "text name");
    assertSafeName(changeKind, "changeKind");
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);

    await batch([
      {
        sql: "DELETE FROM texts WHERE name = ?",
        params: [name],
      },
      {
        sql: "INSERT INTO changes (changed_at, admin_user_no, kind, target) VALUES (?, ?, ?, ?)",
        params: [ts, adminUserNo, changeKind, name],
      },
    ]);
  }

  async function getSetting(name) {
    assertSafeName(name, "setting name");
    const rows = await query("SELECT value FROM settings WHERE name = ?", [name]);
    return rows.length > 0 ? String(rows[0].value) : null;
  }

  async function getAllSettings() {
    const rows = await query("SELECT name, value FROM settings", []);
    const result = {};
    for (const row of rows) {
      result[String(row.name)] = String(row.value);
    }
    return result;
  }

  async function setSetting(name, value, adminUserNo, nowMs = nowFn(), changeKind = "set_setting") {
    assertSafeName(name, "setting name");
    assertSafeName(changeKind, "changeKind");
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);
    if (typeof value !== "string" || value.length === 0 || value.length > 128 || CONTROL_CHARS_RE.test(value)) {
      throw new TypeError("Setting value must be a non-empty string without control characters.");
    }

    await batch([
      {
        sql: [
          "INSERT INTO settings (name, value, updated_by, updated_at)",
          "VALUES (?, ?, ?, ?)",
          "ON CONFLICT(name) DO UPDATE SET",
          "  value = excluded.value,",
          "  updated_by = excluded.updated_by,",
          "  updated_at = excluded.updated_at",
        ].join(" "),
        params: [name, value, adminUserNo, ts],
      },
      {
        sql: "INSERT INTO changes (changed_at, admin_user_no, kind, target) VALUES (?, ?, ?, ?)",
        params: [ts, adminUserNo, changeKind, name],
      },
    ]);
  }

  async function listRecentChanges(limit = 50) {
    const bounded =
      typeof limit === "number" && Number.isInteger(limit)
        ? Math.min(200, Math.max(1, limit))
        : 50;
    const rows = await query(
      "SELECT id, changed_at, admin_user_no, kind, target FROM changes ORDER BY id DESC LIMIT ?",
      [bounded]
    );
    return rows.map((row) => ({
      id: Number(row.id),
      changedAt: Number(row.changed_at),
      adminUserNo: Number(row.admin_user_no),
      kind: String(row.kind),
      target: String(row.target),
    }));
  }

  return {
    isConfigured,
    getDatabaseState,
    query,
    batch,
    initSchema,
    listClans,
    addClans,
    removeClans,
    getClanStatesForMonth,
    setClanMarks,
    lockClan,
    markFullAlertSent,
    pruneClanStatesBefore,
    listTexts,
    setText,
    deleteText,
    getSetting,
    getAllSettings,
    setSetting,
    listRecentChanges,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  SCHEMA_STATEMENTS,
  StoreUnavailableError,
  createStore,
};
