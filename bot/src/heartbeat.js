// Healthchecks.io heartbeat (SPECS S14, P3): ping only while BAND and Postgres look healthy,
// so a stopped or unauthenticated bot stops the pings and the check alerts Discord.
//
// The ping URL contains a private token: it is never logged, and redirects are refused so the
// request cannot be bounced to another host.

const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10000;

function createHeartbeat(deps = {}) {
  const url = typeof deps.url === "string" ? deps.url.trim() : "";
  const intervalMs =
    typeof deps.intervalMs === "number" && deps.intervalMs > 0 ? deps.intervalMs : DEFAULT_INTERVAL_MS;
  const timeoutMs =
    typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_TIMEOUT_MS;
  const logger = deps.logger || require("./logger");
  const nowFn = deps.now || Date.now;
  const fetchFn = deps.fetch || globalThis.fetch;
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;
  const isHealthy = typeof deps.isHealthy === "function" ? deps.isHealthy : () => true;

  let timer = null;
  let stopped = true;
  let lastAttemptAt = 0;
  let lastSuccessAt = 0;
  let consecutiveFailures = 0;

  function isConfigured() {
    return url.length > 0;
  }

  // One ping. Never throws and never logs the URL.
  async function ping() {
    if (!isConfigured() || typeof fetchFn !== "function") return false;
    lastAttemptAt = nowFn();
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const killer = controller
      ? setTimer(() => {
          try {
            controller.abort();
          } catch {
            // Already settled.
          }
        }, timeoutMs)
      : null;

    try {
      const response = await fetchFn(url, {
        method: "GET",
        redirect: "error",
        signal: controller ? controller.signal : undefined,
      });
      if (!response || response.ok !== true) throw new Error("ping refused");
      lastSuccessAt = nowFn();
      consecutiveFailures = 0;
      return true;
    } catch {
      consecutiveFailures += 1;
      logger.warn("Heartbeat ping failed; Healthchecks.io will alert if this continues.");
      return false;
    } finally {
      if (killer) clearTimer(killer);
    }
  }

  function schedule() {
    timer = setTimer(() => {
      timer = null;
      if (stopped) return;
      Promise.resolve()
        .then(runOnce)
        .catch(() => {
          // A heartbeat problem must never reach the bot's main loop.
        })
        .finally(() => {
          if (!stopped) schedule();
        });
    }, intervalMs);
  }

  // One guarded attempt: skip the ping when BAND or Postgres is not healthy (SPECS S14).
  function runOnce() {
    if (!isHealthy()) {
      logger.warn("Heartbeat skipped: BAND session or Postgres is not healthy.");
      return Promise.resolve(false);
    }
    return ping();
  }

  function start() {
    if (!isConfigured() || !stopped) return;
    stopped = false;
    Promise.resolve()
      .then(runOnce)
      .catch(() => {})
      .finally(() => {
        if (!stopped) schedule();
      });
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
  }

  function getState() {
    return {
      configured: isConfigured(),
      intervalMs,
      lastAttemptAt,
      lastSuccessAt,
      consecutiveFailures,
    };
  }

  return { isConfigured, ping, start, stop, getState };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  createHeartbeat,
};
