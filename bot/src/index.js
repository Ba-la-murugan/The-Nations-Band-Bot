// Application entrypoint: loads config, wires bot modules, starts HTTP server and BAND sockets.

const http = require("node:http");
const { loadConfig, getSecretValues } = require("./config");
const defaultLogger = require("./logger");
const { createPermissions } = require("./permissions");
const { createTexts } = require("./texts");
const { createRouter } = require("./router");
const { createTransport } = require("./transport");
const { createHealth } = require("./health");
const { createHeartbeat } = require("./heartbeat");
const { createStore } = require("./store");
const { createClashClient } = require("./clash");
const { createClansHandler } = require("./cwl/clans");
const { createWatcher } = require("./cwl/watcher");
const { createWeightChecker } = require("./weight");

function createApp(deps = {}) {
  const logger = deps.logger || defaultLogger;
  const nowFn = deps.now || Date.now;
  const { config, commands } = deps.loadedConfig || loadConfig(deps.configOptions);

  logger.setLevel(config.LOG_LEVEL);
  logger.setSecrets(getSecretValues(config));

  const permissions = createPermissions(config.ADMIN_USER_NOS);
  const store = deps.store || createStore({ config, logger, now: nowFn, fetch: deps.fetch });
  const texts = createTexts(commands, { store, logger, now: nowFn });
  const clash = deps.clash || createClashClient({ config, logger, fetch: deps.fetch });
  const connection = (deps.createConnection || createTransport)({
    config,
    logger,
    now: nowFn,
    store,
    WebSocket: deps.WebSocket,
    puppeteer: deps.puppeteer,
    sessionManager: deps.sessionManager,
  });
  const sendAlert =
    deps.sendAlert || ((channelId, text) => connection.send(channelId, text, { priority: "alert" }));
  const isAlertChannelConnected =
    deps.isAlertChannelConnected ||
    ((channelId) =>
      connection
        .getChannelStates()
        .some((ch) => ch.channelId === channelId && ch.status === "connected"));
  const watcher =
    deps.watcher ||
    createWatcher({
      store,
      clash,
      logger,
      now: nowFn,
      leagueSpots: commands.leagueSpots,
      alertChannelId: config.ALERT_CHANNEL_ID,
      sendAlert,
      isAlertChannelConnected,
    });
  const clansHandler =
    deps.clansHandler ||
    createClansHandler({
      store,
      clash,
      logger,
      now: nowFn,
      leagueSpots: commands.leagueSpots,
      getCachedClan: watcher.getCachedClan,
    });
  const weightChecker =
    deps.weightChecker ||
    createWeightChecker({
      weightListUrl: config.WEIGHT_LIST_URL,
      store,
      getCachedClan: watcher.getCachedClan,
      logger,
      fetch: deps.fetch,
    });

  const health = createHealth({
    startedAt: nowFn(),
    now: nowFn,
    getChannelStates: connection.getChannelStates,
    getLastLoginFailure: connection.getLastLoginFailure,
    getLastIncomingAt: connection.getLastIncomingAt,
    getTransportName: () => connection.transportName || config.BAND_TRANSPORT,
    getDatabaseState: deps.getDatabaseState || store.getDatabaseState,
    getGameDataOldestAt: deps.getGameDataOldestAt || watcher.getGameDataOldestAt,
  });

  const heartbeat =
    deps.heartbeat ||
    createHeartbeat({
      url: config.HEARTBEAT_URL,
      intervalMs: config.HEARTBEAT_PING_INTERVAL,
      timeoutMs: config.HEARTBEAT_TIMEOUT,
      logger,
      now: nowFn,
      fetch: deps.fetch,
      isHealthy: () => health.evaluateHealth().ok,
    });

  const router = createRouter({
    botUserNo: config.BOT_USER_NO,
    permissions,
    texts,
    logger,
    hasSentMsgTid: connection.hasSentMsgTid,
    consumeCooldown:
      typeof connection.consumeCooldown === "function" ? connection.consumeCooldown : null,
    handlers: {
      status: async () => health.formatStatusText(),
      addclan: clansHandler.handleAddClan,
      removeclan: clansHandler.handleRemoveClan,
      cwlclans: clansHandler.handleCwlClans,
      cwlstarted: clansHandler.handleCwlStarted,
      cwlnotstarted: clansHandler.handleCwlNotStarted,
      cwlth: clansHandler.handleCwlTh,
      settext: texts.handleSetText,
      setlink: texts.handleSetLink,
      checkweight: weightChecker.handleCheckWeight,
      ...(deps.handlers || {}),
    },
  });

  connection.onChat((message) => router.handleMessage(message, connection.send));

  const server = (deps.createServer || http.createServer)(health.handleHttpRequest);
  let stopped = false;

  async function syncStoreFromStartup() {
    if (!store.isConfigured()) return;
    try {
      await store.initSchema();
      const savedTexts = await store.listTexts();
      const loadedCount = texts.loadSavedOverrides(savedTexts);
      logger.info(`Database ready (${loadedCount} saved text/link override(s) loaded).`);
    } catch (err) {
      // A rejected migration must stop the bot and name the file (SPECS S13).
      if (err && err.name === "MigrationError") throw err;
      // An unreachable database must not stop the bot; commands fall back to commands.json (FR-23).
      logger.warn("Database unavailable at startup; continuing with commands.json defaults.");
    }
  }

  function start() {
    stopped = false;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.PORT, () => {
        server.removeListener("error", reject);
        if (stopped) {
          server.close(() => resolve({ port: config.PORT }));
          return;
        }
        const address = server.address();
        const boundPort = address && typeof address === "object" ? address.port : config.PORT;
        logger.info(`HTTP server listening on port ${boundPort}`);

        Promise.resolve()
          .then(() => connection.connect())
          .catch((err) => {
            logger.error(
              "BAND transport failed to connect:",
              err && err.message ? err.message : "unknown error"
            );
          });
        syncStoreFromStartup()
          .then(() => {
            if (!stopped) {
              watcher.start();
              heartbeat.start();
            }
            resolve({ port: boundPort });
          })
          .catch(reject);
      });
    });
  }

  function stop() {
    stopped = true;
    watcher.stop();
    heartbeat.stop();
    connection.close();
    return new Promise((resolve) => {
      const finish = () => {
        if (typeof store.close === "function") {
          store.close().finally(() => resolve());
        } else {
          resolve();
        }
      };
      if (!server.listening) {
        finish();
        return;
      }
      server.close(() => finish());
    });
  }

  return {
    config,
    commands,
    logger,
    permissions,
    texts,
    store,
    clash,
    watcher,
    connection,
    health,
    heartbeat,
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
