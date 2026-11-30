// One-time import of a locally captured BAND session into Postgres (SPECS S16, NFR-03).
//
//   node scripts/save-session.js ../dev-secrets/band-session.json
//
// The file is a local capture of the bot account's BAND cookies + localStorage made on the
// owner's PC. It is encrypted with SESSION_ENCRYPTION_KEY before it leaves this process, so
// the database only ever holds ciphertext. Cookie values are never printed.

const fs = require("node:fs");
const path = require("node:path");
const { loadConfig } = require("../src/config");
const defaultLogger = require("../src/logger");
const { createStore } = require("../src/store");
const { createSessionCipher } = require("../src/transport/session");

const MAX_FILE_BYTES = 512 * 1024;

async function main(argv) {
  const target = typeof argv[2] === "string" ? argv[2].trim() : "";
  if (!target) {
    console.error("Usage: node scripts/save-session.js <captured-session.json>");
    return 1;
  }

  let raw;
  try {
    const file = path.resolve(process.cwd(), target);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES) {
      console.error("The session file must be a normal JSON file under 512 KB.");
      return 1;
    }
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    console.error("The session file could not be read as JSON.");
    return 1;
  }

  const { config } = loadConfig({ skipCommandsFile: true });
  const logger = defaultLogger;
  logger.setLevel(config.LOG_LEVEL);
  logger.setSecrets([config.SESSION_ENCRYPTION_KEY, config.DATABASE_URL].filter(Boolean));

  let payload;
  try {
    payload = createSessionCipher(config.SESSION_ENCRYPTION_KEY).encrypt({
      ...raw,
      savedAt: Date.now(),
    });
  } catch {
    console.error("The captured session could not be encrypted; check SESSION_ENCRYPTION_KEY.");
    return 1;
  }

  const store = createStore({ config, logger });
  try {
    await store.initSchema();
    await store.saveSession(payload, Date.now());
    console.log("session saved");
    return 0;
  } catch {
    console.error("The encrypted session could not be saved; check DATABASE_URL.");
    return 1;
  } finally {
    await store.close();
  }
}

if (require.main === module) {
  main(process.argv).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 1;
    }
  );
}

module.exports = { main };
