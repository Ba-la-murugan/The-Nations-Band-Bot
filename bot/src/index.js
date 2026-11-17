// Application entrypoint: loads config, wires bot modules, starts HTTP server and BAND sockets.

const http = require("node:http");
const { loadConfig, getSecretValues } = require("./config");
const defaultLogger = require("./logger");
const { createPermissions } = require("./permissions");
const { createTexts } = require("./texts");
const { createRouter } = require("./router");
const { createConnection } = require("./ws/connection");
const { createHealth } = require("./health");

function createApp(deps = {}) {
  const logger = deps.logger || defaultLogger;
  const nowFn = deps.now || Date.now;
  const { config, commands } = deps.loadedConfig || loadConfig(deps.configOptions);

  logger.setLevel(config.LOG_LEVEL);
  logger.setSecrets(getSecretValues(config));

  const permissions = createPermissions(config.ADMIN_USER_NOS);
  const texts = createTexts(commands);
  const connection = (deps.createConnection || createConnection)({
    config,
    logger,
    now: nowFn,
    WebSocket: deps.WebSocket,
  });

  const health = createHealth({
    startedAt: nowFn(),
    now: nowFn,
    getChannelStates: connection.getChannelStates,
    getLastLoginFailure: connection.getLastLoginFailure,
    getLastIncomingAt: connection.getLastIncomingAt,
    getDatabaseState: deps.getDatabaseState,
    getGameDataOldestAt: deps.getGameDataOldestAt,
  });

  const router = createRouter({
    botUserNo: config.BOT_USER_NO,
    permissions,
    texts,
    logger,
    hasSentMsgTid: connection.hasSentMsgTid,
    handlers: {
      status: async () => health.formatStatusText(),
      ...(deps.handlers || {}),
    },
  });

  connection.onChat((message) => router.handleMessage(message, connection.send));

  const server = (deps.createServer || http.createServer)(health.handleHttpRequest);

  function start() {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.PORT, () => {
        server.removeListener("error", reject);
        const address = server.address();
        const boundPort = address && typeof address === "object" ? address.port : config.PORT;
        logger.info(`HTTP server listening on port ${boundPort}`);

        if (config.WS_URL) {
          connection.connect();
        } else {
          logger.warn("WS_URL is not configured; skipping BAND WebSocket connection.");
        }
        resolve({ port: boundPort });
      });
    });
  }

  function stop() {
    connection.close();
    return new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  }

  return {
    config,
    commands,
    logger,
    permissions,
    texts,
    connection,
    health,
    router,
    server,
    start,
    stop,
  };
}

if (require.main === module) {
  let app;
  try {
    app = createApp();
  } catch (err) {
    defaultLogger.error("Startup failed:", err.message);
    process.exit(1);
  }

  app.start().catch((err) => {
    defaultLogger.error("HTTP server failed to start:", err.message);
    process.exit(1);
  });

  process.on("SIGTERM", () => {
    app.stop().finally(() => process.exit(0));
  });
  process.on("SIGINT", () => {
    app.stop().finally(() => process.exit(0));
  });
}

module.exports = { createApp };
