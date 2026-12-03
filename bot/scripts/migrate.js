// Applies the add-only migrations in bot/migrations/ and exits (SPECS S12, T-P1-13).
// Used by "just db-setup" before the website grants are applied, and safe to re-run:
// already-applied files are skipped.
//
// Only DATABASE_URL is needed here, so the bot schema can be created before the BAND
// settings (BROWSER_URL, SESSION_ENCRYPTION_KEY) exist yet.
//
//   DATABASE_URL=postgres://... node bot/scripts/migrate.js

const fs = require("node:fs");
const path = require("node:path");
const dotenv = require("dotenv");
const defaultLogger = require("../src/logger");
const { createStore } = require("../src/store");

function loadDatabaseUrl() {
  const envPath = path.resolve(__dirname, "../.env");
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, quiet: true });
  }
  return typeof process.env.DATABASE_URL === "string" ? process.env.DATABASE_URL.trim() : "";
}

async function main() {
  const databaseUrl = loadDatabaseUrl();
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set.");
    return 1;
  }

  const logger = defaultLogger;
  logger.setLevel("INFO");
  // Never print the connection URL, even inside an error message.
  logger.setSecrets([databaseUrl]);

  const store = createStore({ config: { DATABASE_URL: databaseUrl }, logger });
  try {
    const applied = await store.initSchema();
    console.log(`migrations applied (${applied} file(s) checked)`);
    return 0;
  } catch (err) {
    console.error(`migrations failed: ${err && err.message ? err.message : "unknown error"}`);
    return 1;
  } finally {
    await store.close();
  }
}

if (require.main === module) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      // A rejected run must say why; the old silent exit hid setup failures.
      console.error(`migrations failed: ${err && err.message ? err.message : "unknown error"}`);
      process.exitCode = 1;
    }
  );
}

module.exports = { main, loadDatabaseUrl };
