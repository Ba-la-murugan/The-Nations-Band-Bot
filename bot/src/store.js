// Postgres store (PLAN R23) with parameterized queries, add-only migrations,
// change audit log, and outage health tracking (SPECS S12, FR-19, FR-23, NFR-03, NFR-09, NFR-11).

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_POOL_MAX = 5;
const MAX_CLANS = 20;
const CLAN_TAG_RE = /^#[0289PYLQGRJCUV]{3,12}$/;
const CWL_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SAFE_NAME_RE = /^[a-z0-9_]{1,64}$/;
const MIGRATION_FILE_RE = /^\d{3}_[a-z0-9_]+\.sql$/;
const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations");
const SESSION_PAYLOAD_RE = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_SESSION_PAYLOAD_LENGTH = 262144;

// Creating the bot's own schema keeps first boot and local tests self-sufficient.
// On the VPS the schema and user already exist (T-P0-07); the statement is then a no-op.
const ENSURE_SCHEMA_SQL = "CREATE SCHEMA IF NOT EXISTS bot";
const SCHEMA_MIGRATIONS_SQL = [
  "CREATE TABLE IF NOT EXISTS bot.schema_migrations (",
  "  filename TEXT PRIMARY KEY,",
  "  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()",
  ")",
].join("\n");

// Errors that mean "the database is unreachable or too slow", not "this query is wrong".
const OUTAGE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "EPIPE",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "53300",
  "57014",
]);

class StoreUnavailableError extends Error {
  constructor(message = "Database is not available right now.") {
    super(message);
    this.name = "StoreUnavailableError";
  }
}

class MigrationError extends Error {
  constructor(filename, message) {
    super(message);
    this.name = "MigrationError";
    this.filename = filename;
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

// Times are kept in milliseconds inside the bot and stored as timestamptz.
function toDbTime(ms) {
  return new Date(ms);
}

function toMs(value) {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function listMigrationFiles(dir = MIGRATIONS_DIR) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => MIGRATION_FILE_RE.test(name)).sort();
}

function createStore(deps = {}) {
  const config = deps.config || {};
  const logger = deps.logger || require("./logger");
  const nowFn = deps.now || Date.now;
  const timeoutMs =
    typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_TIMEOUT_MS;
  const poolMax =
    typeof deps.poolMax === "number" && deps.poolMax > 0 ? deps.poolMax : DEFAULT_POOL_MAX;
  const migrationsDir = deps.migrationsDir || MIGRATIONS_DIR;

  const databaseUrl = typeof config.DATABASE_URL === "string" ? config.DATABASE_URL.trim() : "";
  const configured = databaseUrl.length > 0;

  let pool = deps.pool || null;
  let dbOk = true;
  let problemSince = 0;

  function getPool() {
    if (pool) return pool;
    const { Pool } = deps.createPool ? { Pool: deps.createPool } : require("pg");
    pool = new Pool({
      connectionString: databaseUrl,
      max: poolMax,
      connectionTimeoutMillis: timeoutMs,
      statement_timeout: timeoutMs,
      query_timeout: timeoutMs,
      application_name: "nations-band-bot",
    });
    // An idle client error must never crash the process.
    pool.on("error", () => {
      markFailure();
      logger.warn("Database connection dropped.");
    });
    return pool;
  }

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

  function isOutage(err) {
    return Boolean(err) && OUTAGE_CODES.has(String(err.code || ""));
  }

  function wrapError(err) {
    if (err instanceof StoreUnavailableError) return err;
    if (isOutage(err)) {
      markFailure();
      logger.warn(`Database request failed (code: ${String(err.code)}).`);
      return new StoreUnavailableError("Database request failed.");
    }
    // Wrong query or bad data: report it, but it is not an outage.
    logger.warn(`Database query rejected (code: ${String(err && err.code ? err.code : "unknown")}).`);
    return new StoreUnavailableError("Database query failed.");
  }

  async function execute(sql, params) {
    if (!configured) {
      throw new StoreUnavailableError("Database is not configured.");
    }
    try {
      const result = await getPool().query(sql, params);
      markSuccess();
      return result;
    } catch (err) {
      throw wrapError(err);
    }
  }

  async function query(sql, params = []) {
    if (typeof sql !== "string" || sql.trim().length === 0) {
      throw new TypeError("SQL query must be a non-empty string.");
    }
    if (!Array.isArray(params)) {
      throw new TypeError("SQL params must be an array.");
    }
    const result = await execute(sql, params);
    return Array.isArray(result.rows) ? result.rows : [];
  }

  function normalizeStatements(statements) {
    if (!Array.isArray(statements) || statements.length === 0) {
      throw new TypeError("Batch statements must be a non-empty array.");
    }
    return statements.map((stmt) => {
      if (!stmt || typeof stmt.sql !== "string" || stmt.sql.trim().length === 0) {
        throw new TypeError("Each batch statement requires a non-empty sql string.");
      }
      const params = stmt.params === undefined ? [] : stmt.params;
      if (!Array.isArray(params)) {
        throw new TypeError("Each batch statement params must be an array.");
      }
      return { sql: stmt.sql, params };
    });
  }

  // One transaction: either every statement lands, or none does.
  async function batch(statements) {
    const normalized = normalizeStatements(statements);
    if (!configured) {
      throw new StoreUnavailableError("Database is not configured.");
    }
    let client;
    try {
      client = await getPool().connect();
    } catch (err) {
      throw wrapError(err);
    }
    try {
      await client.query("BEGIN");
      for (const stmt of normalized) {
        await client.query(stmt.sql, stmt.params);
      }
      await client.query("COMMIT");
      markSuccess();
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The rollback itself failed; the original error is the useful one.
      }
      throw wrapError(err);
    } finally {
      client.release();
    }
  }

  async function initSchema() {
    const files = listMigrationFiles(migrationsDir);
    if (!configured) {
      throw new StoreUnavailableError("Database is not configured.");
    }
    let client;
    try {
      client = await getPool().connect();
    } catch (err) {
      throw wrapError(err);
    }
    try {
      // Serialize the whole bootstrap (schema/table creation included), not just
      // each migration: concurrent first-boots race on the prelude statements.
      await client.query("SELECT pg_advisory_lock(4928173)");
      await client.query(ENSURE_SCHEMA_SQL);
      await client.query(SCHEMA_MIGRATIONS_SQL);
      const applied = await client.query("SELECT filename FROM bot.schema_migrations");
      const done = new Set(applied.rows.map((row) => String(row.filename)));

      for (const file of files) {
        if (done.has(file)) continue;
        let sql;
        try {
          sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
        } catch {
          throw new MigrationError(file, `Cannot read migration file: ${file}`);
        }
        try {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock(4928173)");
          const check = await client.query(
            "SELECT 1 FROM bot.schema_migrations WHERE filename = $1",
            [file]
          );
          if (check.rows.length === 0) {
            await client.query(sql);
            await client.query(
              "INSERT INTO bot.schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING",
              [file]
            );
          }
          await client.query("COMMIT");
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch {
            // Keep the original failure.
          }
          if (isOutage(err)) throw wrapError(err);
          logger.error(`Migration failed: ${file}.`);
          throw new MigrationError(file, `Migration rejected by the database: ${file}`);
        }
      }
      markSuccess();
      return files.length;
    } catch (err) {
      if (err instanceof MigrationError) throw err;
      throw wrapError(err);
    } finally {
      await client.query("SELECT pg_advisory_unlock(4928173)").catch(() => {});
      client.release();
    }
  }

  async function listClans() {
    const rows = await query(
      "SELECT tag, name, added_by, added_at FROM bot.clans ORDER BY added_at ASC, tag ASC",
      []
    );
    return rows.map((row) => ({
      tag: String(row.tag),
      name: String(row.name),
      addedBy: Number(row.added_by),
      addedAt: toMs(row.added_at),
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
        sql: "INSERT INTO bot.clans (tag, name, added_by, added_at) VALUES ($1, $2, $3, $4)",
        params: [entry.tag, cleanName, adminUserNo, toDbTime(ts)],
      });
      statements.push({
        sql: "INSERT INTO bot.changes (changed_at, admin_user_no, kind, target) VALUES ($1, $2, $3, $4)",
        params: [toDbTime(ts), adminUserNo, "add_clan", entry.tag],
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
      // The foreign key cascades too; deleting explicitly keeps the lock rows and the clan in one step.
      statements.push({ sql: "DELETE FROM bot.clan_state WHERE tag = $1", params: [tag] });
      statements.push({ sql: "DELETE FROM bot.clans WHERE tag = $1", params: [tag] });
      statements.push({
        sql: "INSERT INTO bot.changes (changed_at, admin_user_no, kind, target) VALUES ($1, $2, $3, $4)",
        params: [toDbTime(ts), adminUserNo, "remove_clan", tag],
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
        "FROM bot.clan_state",
        "WHERE cwl_month = $1",
      ].join(" "),
      [cwlMonth]
    );
    return rows.map((row) => ({
      tag: String(row.tag),
      cwlMonth: String(row.cwl_month),
      lockedAt: toMs(row.locked_at),
      fullAlertSentAt: toMs(row.full_alert_sent_at),
      adminMark: row.admin_mark === null || row.admin_mark === undefined ? null : String(row.admin_mark),
      markedBy: row.marked_by === null || row.marked_by === undefined ? null : Number(row.marked_by),
      markedAt: toMs(row.marked_at),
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
          "INSERT INTO bot.clan_state AS state (tag, cwl_month, admin_mark, marked_by, marked_at)",
          "VALUES ($1, $2, $3, $4, $5)",
          "ON CONFLICT (tag, cwl_month) DO UPDATE SET",
          "  admin_mark = EXCLUDED.admin_mark,",
          "  marked_by = EXCLUDED.marked_by,",
          "  marked_at = EXCLUDED.marked_at",
        ].join(" "),
        params: [tag, cwlMonth, mark, adminUserNo, toDbTime(ts)],
      });
      statements.push({
        sql: "INSERT INTO bot.changes (changed_at, admin_user_no, kind, target) VALUES ($1, $2, $3, $4)",
        params: [toDbTime(ts), adminUserNo, changeKind, tag],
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
        "INSERT INTO bot.clan_state AS state (tag, cwl_month, locked_at)",
        "VALUES ($1, $2, $3)",
        "ON CONFLICT (tag, cwl_month) DO UPDATE SET",
        "  locked_at = COALESCE(state.locked_at, EXCLUDED.locked_at)",
      ].join(" "),
      [tag, cwlMonth, toDbTime(ts)]
    );
  }

  async function markFullAlertSent(tag, cwlMonth, nowMs = nowFn()) {
    assertClanTag(tag);
    assertCwlMonth(cwlMonth);
    const ts = assertTimestamp(nowMs);
    await query(
      [
        "INSERT INTO bot.clan_state AS state (tag, cwl_month, full_alert_sent_at)",
        "VALUES ($1, $2, $3)",
        "ON CONFLICT (tag, cwl_month) DO UPDATE SET",
        "  full_alert_sent_at = COALESCE(state.full_alert_sent_at, EXCLUDED.full_alert_sent_at)",
      ].join(" "),
      [tag, cwlMonth, toDbTime(ts)]
    );
  }

  async function pruneClanStatesBefore(minCwlMonth) {
    assertCwlMonth(minCwlMonth);
    await query("DELETE FROM bot.clan_state WHERE cwl_month < $1", [minCwlMonth]);
  }

  async function listTexts() {
    const rows = await query("SELECT name, value, updated_by, updated_at FROM bot.texts", []);
    return rows.map((row) => ({
      name: String(row.name),
      value: String(row.value),
      updatedBy: Number(row.updated_by),
      updatedAt: toMs(row.updated_at),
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
          "INSERT INTO bot.texts (name, value, updated_by, updated_by_actor, updated_at)",
          "VALUES ($1, $2, $3, NULL, $4)",
          "ON CONFLICT (name) DO UPDATE SET",
          "  value = EXCLUDED.value,",
          "  updated_by = EXCLUDED.updated_by,",
          "  updated_by_actor = NULL,",
          "  updated_at = EXCLUDED.updated_at",
        ].join(" "),
        params: [name, value, adminUserNo, toDbTime(ts)],
      },
      {
        // Never record the text's full content in changes (SPECS S12).
        sql: "INSERT INTO bot.changes (changed_at, admin_user_no, kind, target) VALUES ($1, $2, $3, $4)",
        params: [toDbTime(ts), adminUserNo, changeKind, name],
      },
    ]);
  }

  async function deleteText(name, adminUserNo, nowMs = nowFn(), changeKind = "reset_text") {
    assertSafeName(name, "text name");
    assertSafeName(changeKind, "changeKind");
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);

    await batch([
      { sql: "DELETE FROM bot.texts WHERE name = $1", params: [name] },
      {
        sql: "INSERT INTO bot.changes (changed_at, admin_user_no, kind, target) VALUES ($1, $2, $3, $4)",
        params: [toDbTime(ts), adminUserNo, changeKind, name],
      },
    ]);
  }

  async function getSetting(name) {
    assertSafeName(name, "setting name");
    const rows = await query("SELECT value FROM bot.settings WHERE name = $1", [name]);
    return rows.length > 0 ? String(rows[0].value) : null;
  }

  async function getAllSettings() {
    const rows = await query("SELECT name, value FROM bot.settings", []);
    const result = {};
    for (const row of rows) {
      const key = String(row.name);
      if (
        SAFE_NAME_RE.test(key) &&
        key !== "__proto__" &&
        key !== "constructor" &&
        key !== "prototype"
      ) {
        result[key] = String(row.value);
      }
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
          "INSERT INTO bot.settings (name, value, updated_by, updated_at)",
          "VALUES ($1, $2, $3, $4)",
          "ON CONFLICT (name) DO UPDATE SET",
          "  value = EXCLUDED.value,",
          "  updated_by = EXCLUDED.updated_by,",
          "  updated_at = EXCLUDED.updated_at",
        ].join(" "),
        params: [name, value, adminUserNo, toDbTime(ts)],
      },
      {
        sql: "INSERT INTO bot.changes (changed_at, admin_user_no, kind, target) VALUES ($1, $2, $3, $4)",
        params: [toDbTime(ts), adminUserNo, changeKind, name],
      },
    ]);
  }

  async function setSystemSetting(name, value, nowMs = nowFn()) {
    assertSafeName(name, "setting name");
    const ts = assertTimestamp(nowMs);
    if (typeof value !== "string" || value.length === 0 || value.length > 128 || CONTROL_CHARS_RE.test(value)) {
      throw new TypeError("Setting value must be a non-empty string without control characters.");
    }
    await query(
      [
        "INSERT INTO bot.settings (name, value, updated_by, updated_at)",
        "VALUES ($1, $2, 0, $3)",
        "ON CONFLICT (name) DO UPDATE SET",
        "  value = EXCLUDED.value,",
        "  updated_by = EXCLUDED.updated_by,",
        "  updated_at = EXCLUDED.updated_at",
      ].join(" "),
      [name, value, toDbTime(ts)]
    );
  }

  // ============================================================
  // WEBSITE CONTRACT (B1-B5: board, text_defaults, command_names, commands)
  // ============================================================
  async function replaceBoard(entries = [], checkedAtMs = nowFn()) {
    if (!Array.isArray(entries)) {
      throw new TypeError("Board entries must be an array.");
    }
    const ts = assertTimestamp(checkedAtMs, "checkedAtMs");
    const dbTime = toDbTime(ts);
    const statements = [{ sql: "DELETE FROM bot.board", params: [] }];

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || typeof entry !== "object") continue;
      assertClanTag(entry.tag);
      assertCwlMonth(entry.cwlMonth);
      const name = sanitizeClanName(entry.name) || entry.tag;
      const league = sanitizeClanName(entry.league) || "Unranked";
      const state = sanitizeClanName(entry.state) || "Unknown";
      const filled = Math.max(0, Math.trunc(Number(entry.filled) || 0));
      const spots = Math.max(0, Math.trunc(Number(entry.spots) || 0));
      const sortOrder = Number.isInteger(entry.sortOrder) ? entry.sortOrder : i;
      let badgeUrl = null;
      if (typeof entry.badgeUrl === "string" && entry.badgeUrl.length <= 500 && !/\s/.test(entry.badgeUrl)) {
        try {
          const parsed = new URL(entry.badgeUrl);
          if (
            parsed.protocol === "https:" &&
            !parsed.username &&
            !parsed.password &&
            (parsed.hostname === "api-assets.clashofclans.com" ||
              parsed.hostname.endsWith(".clashofclans.com"))
          ) {
            badgeUrl = parsed.toString();
          }
        } catch {
          badgeUrl = null;
        }
      }
      statements.push({
        sql: [
          "INSERT INTO bot.board (tag, name, league, filled, spots, state, cwl_month, sort_order, checked_at, badge_url)",
          "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        ].join(" "),
        params: [entry.tag, name, league, filled, spots, state, entry.cwlMonth, sortOrder, dbTime, badgeUrl],
      });
    }

    statements.push({
      sql: [
        "INSERT INTO bot.settings (name, value, updated_by, updated_at)",
        "VALUES ('board_checked_at', $1, 0, $2)",
        "ON CONFLICT (name) DO UPDATE SET",
        "  value = EXCLUDED.value,",
        "  updated_by = EXCLUDED.updated_by,",
        "  updated_at = EXCLUDED.updated_at",
      ].join(" "),
      params: [dbTime.toISOString(), dbTime],
    });

    await batch(statements);
  }

  async function syncTextDefaults(entries = [], nowMs = nowFn()) {
    if (!Array.isArray(entries)) {
      throw new TypeError("Text default entries must be an array.");
    }
    const ts = assertTimestamp(nowMs);
    const dbTime = toDbTime(ts);
    const statements = [{ sql: "DELETE FROM bot.text_defaults", params: [] }];
    for (const entry of entries) {
      if (!entry || typeof entry.name !== "string" || typeof entry.value !== "string") continue;
      assertSafeName(entry.name, "text default name");
      statements.push({
        sql: "INSERT INTO bot.text_defaults (name, value, synced_at) VALUES ($1, $2, $3)",
        params: [entry.name, entry.value, dbTime],
      });
    }
    await batch(statements);
  }

  async function syncCommandNames(specs = [], nowMs = nowFn()) {
    if (!Array.isArray(specs)) {
      throw new TypeError("Command specs must be an array.");
    }
    const ts = assertTimestamp(nowMs);
    const dbTime = toDbTime(ts);
    const statements = [{ sql: "DELETE FROM bot.command_names", params: [] }];
    for (const spec of specs) {
      if (!spec || typeof spec.name !== "string") continue;
      assertSafeName(spec.name, "command name");
      const aliases = Array.isArray(spec.aliases) ? spec.aliases.join(",") : "";
      const access = spec.access === "admin" ? "admin" : "public";
      const description = typeof spec.description === "string" ? spec.description.slice(0, 200) : "";
      statements.push({
        sql: [
          "INSERT INTO bot.command_names (name, aliases, access, description, synced_at)",
          "VALUES ($1, $2, $3, $4, $5)",
        ].join(" "),
        params: [spec.name, aliases, access, description, dbTime],
      });
    }
    await batch(statements);
  }

  async function listCommands() {
    const rows = await query(
      "SELECT name, value, updated_by, updated_at FROM bot.commands ORDER BY name ASC",
      []
    );
    return rows.map((row) => ({
      name: String(row.name),
      value: String(row.value),
      updatedBy: String(row.updated_by),
      updatedAt: toMs(row.updated_at),
    }));
  }

  async function listClanSpotOverrides() {
    const rows = await query(
      "SELECT tag, spots FROM bot.clan_spot_overrides ORDER BY tag ASC",
      []
    );
    const result = Object.create(null);
    for (const row of rows) {
      const tag = typeof row.tag === "string" ? row.tag : "";
      const spots = Number(row.spots);
      if (CLAN_TAG_RE.test(tag) && Number.isInteger(spots) && spots >= 1 && spots <= 50) {
        result[tag] = spots;
      }
    }
    return result;
  }

  async function listAdmins() {
    const rows = await query("SELECT user_no FROM bot.admins ORDER BY user_no ASC", []);
    const out = [];
    for (const row of rows) {
      const num = Number(row.user_no);
      if (Number.isSafeInteger(num) && num > 0) {
        out.push(num);
      }
    }
    return out;
  }

  async function addAdmin(targetUserNo, adminUserNo, nowMs = nowFn()) {
    assertPositiveAdmin(targetUserNo);
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);
    await batch([
      {
        sql: [
          "INSERT INTO bot.admins (user_no, added_by, added_at)",
          "VALUES ($1, $2, $3)",
          "ON CONFLICT (user_no) DO NOTHING",
        ].join(" "),
        params: [targetUserNo, adminUserNo, toDbTime(ts)],
      },
      {
        sql: "INSERT INTO bot.changes (changed_at, admin_user_no, kind, target) VALUES ($1, $2, $3, $4)",
        params: [toDbTime(ts), adminUserNo, "add_admin", String(targetUserNo)],
      },
    ]);
  }

  async function upsertCommand(name, value, adminUserNo, nowMs = nowFn(), changeKind = "set_command") {
    if (typeof name !== "string" || !/^[a-z0-9_]{1,32}$/.test(name)) {
      throw new TypeError("Invalid command name.");
    }
    assertSafeName(changeKind, "changeKind");
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);
    if (typeof value !== "string" || value.length === 0 || value.length > 2000) {
      throw new TypeError("Command value must be 1 to 2000 characters.");
    }
    const nonLineBreakControl = /[\u0000-\u0009\u000b-\u001f\u007f]/;
    if (nonLineBreakControl.test(value)) {
      throw new TypeError("Command value must not contain control characters.");
    }

    await batch([
      {
        sql: [
          "INSERT INTO bot.commands (name, value, updated_by, updated_at)",
          "VALUES ($1, $2, $3, $4)",
          "ON CONFLICT (name) DO UPDATE SET",
          "  value = EXCLUDED.value,",
          "  updated_by = EXCLUDED.updated_by,",
          "  updated_at = EXCLUDED.updated_at",
        ].join(" "),
        params: [name, value, String(adminUserNo), toDbTime(ts)],
      },
      {
        sql: "INSERT INTO bot.changes (changed_at, admin_user_no, kind, target) VALUES ($1, $2, $3, $4)",
        params: [toDbTime(ts), adminUserNo, changeKind, name],
      },
    ]);
  }

  async function renameCommand(oldName, newName, adminUserNo, nowMs = nowFn()) {
    if (typeof oldName !== "string" || !/^[a-z0-9_]{1,32}$/.test(oldName)) {
      throw new TypeError("Invalid old command name.");
    }
    if (typeof newName !== "string" || !/^[a-z0-9_]{1,32}$/.test(newName)) {
      throw new TypeError("Invalid new command name.");
    }
    assertPositiveAdmin(adminUserNo);
    const ts = assertTimestamp(nowMs);
    if (!configured) {
      throw new StoreUnavailableError("Database is not configured.");
    }

    let client;
    try {
      client = await getPool().connect();
    } catch (err) {
      throw wrapError(err);
    }
    try {
      await client.query("BEGIN");
      const updateRes = await client.query(
        "UPDATE bot.commands SET name = $2, updated_by = $3, updated_at = $4 WHERE name = $1",
        [oldName, newName, String(adminUserNo), toDbTime(ts)]
      );
      if (!updateRes || updateRes.rowCount === 0) {
        await client.query("ROLLBACK");
        markSuccess();
        return false;
      }
      await client.query(
        "INSERT INTO bot.changes (changed_at, admin_user_no, kind, target) VALUES ($1, $2, $3, $4)",
        [toDbTime(ts), adminUserNo, "rename_command", `${oldName}->${newName}`]
      );
      await client.query("COMMIT");
      markSuccess();
      return true;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Keep original failure.
      }
      throw wrapError(err);
    } finally {
      client.release();
    }
  }

  // ============================================================
  // ENCRYPTED BAND SESSION (NFR-03: no container disk state)
  // ============================================================
  async function getSession() {
    const rows = await query("SELECT payload, updated_at FROM bot.band_session WHERE id = 1", []);
    if (rows.length === 0) return null;
    return {
      payload: String(rows[0].payload),
      updatedAt: toMs(rows[0].updated_at),
    };
  }

  async function saveSession(payload, nowMs = nowFn()) {
    if (typeof payload !== "string" || !SESSION_PAYLOAD_RE.test(payload)) {
      throw new TypeError("Invalid session payload: expected encrypted text.");
    }
    if (payload.length > MAX_SESSION_PAYLOAD_LENGTH) {
      throw new RangeError("Session payload is too large.");
    }
    const ts = assertTimestamp(nowMs);
    await query(
      [
        "INSERT INTO bot.band_session AS session (id, payload, updated_at)",
        "VALUES (1, $1, $2)",
        "ON CONFLICT (id) DO UPDATE SET",
        "  payload = EXCLUDED.payload,",
        "  updated_at = EXCLUDED.updated_at",
      ].join(" "),
      [payload, toDbTime(ts)]
    );
  }

  async function listRecentChanges(limit = 50) {
    const bounded =
      typeof limit === "number" && Number.isInteger(limit)
        ? Math.min(200, Math.max(1, limit))
        : 50;
    const rows = await query(
      "SELECT id, changed_at, admin_user_no, kind, target FROM bot.changes ORDER BY id DESC LIMIT $1",
      [bounded]
    );
    return rows.map((row) => ({
      id: Number(row.id),
      changedAt: toMs(row.changed_at),
      adminUserNo: Number(row.admin_user_no),
      kind: String(row.kind),
      target: String(row.target),
    }));
  }

  async function close() {
    if (!pool) return;
    const current = pool;
    pool = null;
    try {
      await current.end();
    } catch {
      // Closing an already-broken pool is not an error worth reporting.
    }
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
    setSystemSetting,
    replaceBoard,
    syncTextDefaults,
    syncCommandNames,
    listCommands,
    listClanSpotOverrides,
    listAdmins,
    addAdmin,
    upsertCommand,
    renameCommand,
    getSession,
    saveSession,
    listRecentChanges,
    close,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_POOL_MAX,
  ENSURE_SCHEMA_SQL,
  SCHEMA_MIGRATIONS_SQL,
  StoreUnavailableError,
  MigrationError,
  createStore,
  listMigrationFiles,
};
