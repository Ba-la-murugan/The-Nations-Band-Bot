// Applies the add-only migrations in bot/migrations/ and exits (SPECS S12, T-P1-13).
// Used by "just db-setup" before the website grants are applied, and safe to re-run:
// already-applied files are skipped.
//
//   DATABASE_URL=postgres://... node bot/scripts/migrate.js

const { loadConfig } = require("../src/config");
const defaultLogger = require("../src/logger");
const { createStore } = require("../src/store");

async function main() {
  const { config } = loadConfig({ skipCommandsFile: true });
  const logger = defaultLogger;
  logger.setLevel(config.LOG_LEVEL);
  logger.setSecrets([config.DATABASE_URL].filter(Boolean));

  if (!config.DATABASE_URL) {
    console.error("DATABASE_URL is not set.");
    return 1;
  }

  const store = createStore({ config, logger });
  try {
    const applied = await store.initSchema();
    console.log(`migrations applied (${applied} file(s) checked)`);
    return 0;
  } catch (err) {
    // A rejected migration names its file; an unreachable database is reported generically.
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
    () => {
      process.exitCode = 1;
    }
  );
}

module.exports = { main };
