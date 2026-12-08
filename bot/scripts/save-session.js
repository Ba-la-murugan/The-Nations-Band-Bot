// One-time import of a locally captured BAND session into Postgres (SPECS S16, NFR-03).
//
//   node scripts/save-session.js ../dev-secrets/band-session.json
//
// The file is a local capture of the bot account's BAND cookies + localStorage made on the
// owner's PC. It is encrypted with SESSION_ENCRYPTION_KEY before it leaves this process, so
// the database only ever holds ciphertext. Cookie values are never printed.
//
// Only SESSION_ENCRYPTION_KEY and DATABASE_URL are needed here, so a session can be imported
// before the rest of the BAND settings are filled in.

const fs = require("node:fs");
const path = require("node:path");
const dotenv = require("dotenv");
const defaultLogger = require("../src/logger");
const { createStore } = require("../src/store");
const { createSessionCipher } = require("../src/transport/session");

const MAX_FILE_BYTES = 512 * 1024;

function loadSessionSettings() {
  const envPath = path.resolve(__dirname, "../.env");
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, quiet: true });
  }
  return {
    sessionKey:
      typeof process.env.SESSION_ENCRYPTION_KEY === "string"
        ? process.env.SESSION_ENCRYPTION_KEY.trim()
        : "",
    databaseUrl:
      typeof process.env.DATABASE_URL === "string" ? process.env.DATABASE_URL.trim() : "",
  };
}

async function readStdin(maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    process.stdin.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        process.stdin.destroy();
        reject(new Error("oversized"));
        return;
      }
      chunks.push(buf);
    });
    process.stdin.on("end", () => {
      if (total === 0) {
        reject(new Error("empty"));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", reject);
  });
}

async function main(argv) {
  const target = typeof argv[2] === "string" ? argv[2].trim() : "";
  if (!target) {
    console.error("Usage: node scripts/save-session.js <captured-session.json | ->");
    return 1;
  }

  let raw;
  try {
    if (target === "-") {
      const text = await readStdin(MAX_FILE_BYTES);
      raw = JSON.parse(text);
    } else {
      const file = path.resolve(process.cwd(), target);
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES) {
        console.error("The session file must be a normal JSON file under 512 KB.");
        return 1;
      }
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    }
  } catch {
    console.error(`The session file could not be read as JSON: ${target}`);
    return 1;
  }

  const { sessionKey, databaseUrl } = loadSessionSettings();
  if (!sessionKey) {
    console.error("SESSION_ENCRYPTION_KEY is not set.");
    return 1;
  }
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set.");
    return 1;
  }

  const logger = defaultLogger;
  logger.setLevel("INFO");
  logger.setSecrets([sessionKey, databaseUrl]);

  let payload;
  try {
    payload = createSessionCipher(sessionKey).encrypt({
      ...raw,
      savedAt: Date.now(),
    });
  } catch {
    console.error("The captured session could not be encrypted; check SESSION_ENCRYPTION_KEY.");
    return 1;
  }

  const store = createStore({ config: { DATABASE_URL: databaseUrl }, logger });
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

module.exports = { main, loadSessionSettings };
