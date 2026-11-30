// Picks the BAND transport from BAND_TRANSPORT (SPECS S3): "puppeteer" by default, and the
// reviewed WebSocket client kept as the instant text-only fallback. Both expose the same
// small interface, so index.js wires one object without knowing which is active.

const { createConnection } = require("../ws/connection");
const { createPuppeteerClient } = require("./puppeteer");
const { createSessionCipher, createSessionManager } = require("./session");

function resolveTransportName(config) {
  const name = config && typeof config.BAND_TRANSPORT === "string" ? config.BAND_TRANSPORT : "";
  return name === "ws" ? "ws" : "puppeteer";
}

function buildSessionManager(deps, config) {
  if (deps.sessionManager) return deps.sessionManager;
  const key = config && config.SESSION_ENCRYPTION_KEY;
  if (typeof key !== "string" || key.trim().length === 0) return null;
  try {
    return createSessionManager({
      cipher: createSessionCipher(key),
      store: deps.store || null,
      logger: deps.logger,
      now: deps.now,
    });
  } catch {
    // Config validation already covers this; never let the transport crash on a bad key.
    return null;
  }
}

function createTransport(deps = {}) {
  const config = deps.config || {};
  const logger = deps.logger || require("../logger");
  const name = resolveTransportName(config);

  if (name === "ws") {
    const connection = createConnection(deps);
    return {
      ...connection,
      transportName: "ws",
      connect() {
        if (!config.WS_URL) {
          logger.warn("WS_URL is not configured; skipping BAND WebSocket connection.");
          return Promise.resolve();
        }
        return Promise.resolve(connection.connect());
      },
    };
  }

  const sessionManager = buildSessionManager(deps, config);
  return createPuppeteerClient({ ...deps, sessionManager });
}

module.exports = {
  resolveTransportName,
  createTransport,
};
